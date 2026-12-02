import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

async function startServer(directory: string, extraEnv: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
    env: { ...process.env, ...extraEnv, CUTSO_DATA: directory, CUTSO_ALLOW_REGISTRATION: "1", PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let diagnostic = "";
  child.stderr.on("data", (chunk) => { diagnostic += chunk; });
  const lines = createInterface({ input: child.stdout });
  for await (const line of lines) {
    const port = line.match(/Cutso listening on http:\/\/0\.0\.0\.0:(\d+)/)?.[1];
    if (port) {
      return {
        async request(route: string, method = "GET", token = "", body?: object) {
          return fetch(`http://127.0.0.1:${port}${route}`, {
            method,
            headers: { authorization: "Bearer " + token, "content-type": "application/json" },
            body: body ? JSON.stringify(body) : undefined,
          });
        },
        async stop() {
          child.kill("SIGTERM");
          await exited;
        },
      };
    }
  }
  throw new Error("Server startup failed: " + diagnostic);
}

test("MCP tools expose updated clip/video options, cancel_job, list_renders scope, and batch schedule_post", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-mcp-tools-"));
  const server = await startServer(directory);
  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  connection.exec("PRAGMA busy_timeout = 5000");
  t.after(async () => {
    connection.close();
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const reg = await (await server.request("/api/auth/register", "POST", "", {
    email: "mcp@example.test",
    password: "test-password",
  })).json();
  const { token } = await (await server.request("/api/settings/mcp/tokens", "POST", reg.token, {
    label: "Audit Test",
  })).json();

  const mcpCall = async (method: string, params?: object) => {
    const resp = await server.request("/mcp", "POST", token, {
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    });
    assert.equal(resp.status, 200);
    return resp.json();
  };

  const listed = await mcpCall("tools/list");
  const tools = new Map<string, { inputSchema: { properties: Record<string, Record<string, unknown>>; required?: string[] } }>(
    listed.result.tools.map((tool: { name: string; inputSchema: { properties: Record<string, Record<string, unknown>>; required?: string[] } }) => [tool.name, tool])
  );

  const addVideoProps = tools.get("add_video_url")!.inputSchema.properties;
  assert.ok(addVideoProps.trim_start);
  assert.ok(addVideoProps.trim_end);
  assert.ok(addVideoProps.auto_render_on_ai);
  assert.ok(addVideoProps.caption_position);
  assert.ok(addVideoProps.smart_framing);
  assert.equal(addVideoProps.force_whisper.type, "boolean");
  assert.equal(tools.get("transcribe_video")!.inputSchema.properties.force_whisper.type, "boolean");

  const genClipsProps = tools.get("generate_clips_with_ai")!.inputSchema.properties;
  assert.ok(genClipsProps.trim_start);
  assert.ok(genClipsProps.trim_end);
  assert.ok(genClipsProps.auto_render_on_ai);
  assert.ok(genClipsProps.caption_language);

  const updateClipProps = tools.get("update_clip")!.inputSchema.properties;
  assert.deepEqual(updateClipProps.smart_framing.enum, ["default", "off", "auto"]);
  assert.deepEqual(updateClipProps.caption_position.enum, ["auto", "bottom", "center"]);

  const renderClipProps = tools.get("render_clip")!.inputSchema.properties;
  assert.equal(renderClipProps.crop_x.minimum, 0);
  assert.equal(renderClipProps.crop_x.maximum, 1);

  assert.ok(tools.has("render_all_clips"));
  const renderAllProps = tools.get("render_all_clips")!.inputSchema.properties;
  assert.ok(renderAllProps.only_unrendered);
  assert.ok(renderAllProps.smart_framing);
  assert.ok(renderAllProps.caption_position);

  assert.ok(tools.has("cancel_job"));
  const cancelJobProps = tools.get("cancel_job")!.inputSchema.properties;
  assert.ok(cancelJobProps.job_id);
  assert.ok(cancelJobProps.video_id);
  assert.ok(cancelJobProps.render_id);

  const listRendersProps = tools.get("list_renders")!.inputSchema.properties;
  assert.deepEqual(listRendersProps.scope.enum, ["all", "used"]);

  assert.ok(tools.has("sync_account"));
  assert.ok(tools.get("sync_account")!.inputSchema.properties.account_id);

  const scheduleSchema = tools.get("schedule_post")!.inputSchema;
  assert.ok(scheduleSchema.properties.targets);
  assert.equal(scheduleSchema.properties.tiktok_privacy, undefined);
  assert.equal(tools.has("get_tiktok_posting_options"), false);
  assert.deepEqual(scheduleSchema.required, ["render_id", "title"]);

  assert.ok(tools.has("update_post"));
  const updatePostProps = tools.get("update_post")!.inputSchema.properties;
  assert.ok(updatePostProps.post_id);
  assert.ok(updatePostProps.post_ids);
  assert.ok(updatePostProps.channel_ids);
  assert.ok(updatePostProps.scheduled_at);
  assert.ok(updatePostProps.title);
  assert.ok(updatePostProps.description);
  assert.ok(updatePostProps.account_id);
  assert.ok(updatePostProps.render_id);

  // Seed a video with real media file, transcript, and 2 clips
  const mediaPath = path.join(directory, "sample.mp4");
  fs.writeFileSync(mediaPath, Buffer.alloc(1024, 1));
  connection
    .prepare(
      `INSERT INTO videos (id,user_id,title,duration,path,has_real_media,options,status,created_at)
       VALUES ('v1',?,'Sample',120,?,1,'{"smart_framing":"off","caption_position":"auto"}','ready',1)`
    )
    .run(reg.id, mediaPath);
  connection
    .prepare(
      `INSERT INTO transcripts (video_id,language,duration,source,segments)
       VALUES ('v1','en',120,'manual','[{"start":0,"end":15,"text":"First part","words":[]},{"start":20,"end":45,"text":"Second part","words":[]}]')`
    )
    .run();
  connection
    .prepare(
      `INSERT INTO clips (id,video_id,title,description,hashtags,start,end,score,reason,options,created_at)
       VALUES ('c1','v1','Clip 1','','',0,15,9,'','{}',1),
              ('c2','v1','Clip 2','','',20,45,8,'','{}',2)`
    )
    .run();

  // update_clip: set smart_framing='auto', caption_position='center', then reset smart_framing='default'
  const setRes = await mcpCall("tools/call", {
    name: "update_clip",
    arguments: { clip_id: "c1", smart_framing: "auto", caption_position: "center" },
  });
  assert.equal(setRes.result.isError, false);
  assert.equal(setRes.result.structuredContent.smart_framing, "auto");
  assert.equal(setRes.result.structuredContent.options.smart_framing, "auto");
  assert.equal(setRes.result.structuredContent.options.caption_position, "center");

  const resetRes = await mcpCall("tools/call", {
    name: "update_clip",
    arguments: { clip_id: "c1", smart_framing: "default" },
  });
  assert.equal(resetRes.result.isError, false);
  assert.equal(resetRes.result.structuredContent.smart_framing, "off");
  assert.equal(resetRes.result.structuredContent.options.smart_framing, undefined);

  // get_video_config_and_transcript before renders
  const cfgBefore = await mcpCall("tools/call", {
    name: "get_video_config_and_transcript",
    arguments: { video_id: "v1" },
  });
  assert.equal(cfgBefore.result.structuredContent.has_renders, false);
  assert.equal(cfgBefore.result.structuredContent.caption_language, cfgBefore.result.structuredContent.transcript.language);
  assert.equal(cfgBefore.result.structuredContent.caption_source, cfgBefore.result.structuredContent.transcript.source);
  assert.equal(cfgBefore.result.structuredContent.audio_language, null);
  assert.equal(cfgBefore.result.structuredContent.options.caption_position, "auto");

  // render_all_clips queues both clips and exposes queue_stage / queue_position
  const renderAllRes = await mcpCall("tools/call", {
    name: "render_all_clips",
    arguments: { video_id: "v1" },
  });
  assert.equal(renderAllRes.result.isError, false);
  assert.equal(renderAllRes.result.structuredContent.total_clips, 2);
  assert.equal(renderAllRes.result.structuredContent.queued_count, 2);
  assert.equal(renderAllRes.result.structuredContent.skipped_count, 0);
  assert.equal(renderAllRes.result.structuredContent.renders[0].queue_stage, "render");

  // render_all_clips with only_unrendered=true skips clips that already have queued/active/completed renders
  const skipRes = await mcpCall("tools/call", {
    name: "render_all_clips",
    arguments: { video_id: "v1", only_unrendered: true },
  });
  assert.equal(skipRes.result.isError, false);
  assert.equal(skipRes.result.structuredContent.queued_count, 0);
  assert.equal(skipRes.result.structuredContent.skipped_count, 2);

  // get_video_config_and_transcript after renders
  const cfgAfter = await mcpCall("tools/call", {
    name: "get_video_config_and_transcript",
    arguments: { video_id: "v1" },
  });
  assert.equal(cfgAfter.result.structuredContent.has_renders, true);

  // Seed a queued render + job explicitly to test cancel_job without worker race
  connection
    .prepare(
      `INSERT INTO jobs (id,kind,payload,user_id,status,progress,message,created_at,updated_at)
       VALUES ('j-cancel','render','{"render_id":"r-cancel","clip_id":"c1"}',?,'queued',10,'queued',1,1)`
    )
    .run(reg.id);
  connection
    .prepare(
      `INSERT INTO renders (id,clip_id,job_id,options,status,created_at)
       VALUES ('r-cancel','c1','j-cancel','{}','queued',1)`
    )
    .run();

  const cancelRes = await mcpCall("tools/call", {
    name: "cancel_job",
    arguments: { render_id: "r-cancel" },
  });
  assert.equal(cancelRes.result.isError, false);
  assert.equal(cancelRes.result.structuredContent.ok, true);
  assert.equal(cancelRes.result.structuredContent.kind, "render");
  assert.equal(cancelRes.result.structuredContent.id, "r-cancel");
  assert.equal(cancelRes.result.structuredContent.status, "cancelled");

  const cancelAgainRes = await mcpCall("tools/call", {
    name: "cancel_job",
    arguments: { render_id: "r-cancel" },
  });
  assert.equal(cancelAgainRes.result.isError, true);

  // tasks/cancel cancels a queued render task
  connection
    .prepare(
      `INSERT INTO jobs (id,kind,payload,user_id,status,progress,message,created_at,updated_at)
       VALUES ('j-task-cancel','render','{"render_id":"r-task-cancel","clip_id":"c2"}',?,'queued',10,'queued',1,1)`
    )
    .run(reg.id);
  connection
    .prepare(
      `INSERT INTO renders (id,clip_id,job_id,options,status,created_at)
       VALUES ('r-task-cancel','c2','j-task-cancel','{}','queued',1)`
    )
    .run();
  const taskCancelRes = await mcpCall("tasks/cancel", { taskId: "j-task-cancel" });
  assert.equal(taskCancelRes.result.status, "cancelled");
  assert.equal(connection.prepare("SELECT status FROM renders WHERE id = 'r-task-cancel'").get(), undefined);
  const cancelledJob = connection.prepare("SELECT status FROM jobs WHERE id = 'j-task-cancel'").get() as { status: string };
  assert.equal(cancelledJob.status, "cancelled");

  // list_renders scope="used" vs "all"
  const exportPath = path.join(directory, "export.mp4");
  fs.writeFileSync(exportPath, "mp4");
  connection
    .prepare(
      `INSERT INTO renders (id,clip_id,path,options,status,duration,size,downloaded_at,created_at)
       VALUES ('r-unused','c1',?,'{}','completed',15,3,NULL,100),
              ('r-used','c2',?,'{}','completed',25,3,200,101)`
    )
    .run(exportPath, exportPath);

  const allRenders = await mcpCall("tools/call", {
    name: "list_renders",
    arguments: { scope: "all" },
  });
  const allIds = allRenders.result.structuredContent.renders.map((r: { id: string }) => r.id);
  assert.ok(allIds.includes("r-unused"));
  assert.ok(allIds.includes("r-used"));

  const usedRenders = await mcpCall("tools/call", {
    name: "list_renders",
    arguments: { scope: "used" },
  });
  assert.deepEqual(
    usedRenders.result.structuredContent.renders.map((r: { id: string }) => r.id),
    ["r-used"]
  );

  // schedule_post batch targets (atomic validation + multi-account creation)
  connection
    .prepare(
      `INSERT INTO accounts (id,user_id,provider,network,label,credentials,channels,created_at)
       VALUES ('acc-1',?,'webhook','webhook','Hook 1','{"url":"https://example.test/h1"}',NULL,1),
              ('acc-2',?,'schedule-n-chill','tiktok','TikTok','{"api_key":"test-key"}','[{"id":"3","identifier":"tiktok","name":"TikTok"}]',1)`
    )
    .run(reg.id, reg.id);

  const futureAt = Math.floor(Date.now() / 1000) + 3600;
  const badBatch = await mcpCall("tools/call", {
    name: "schedule_post",
    arguments: {
      render_id: "r-used",
      title: "Batch post",
      scheduled_at: futureAt,
      targets: [{ account_id: "acc-1" }, { account_id: "missing-acc" }],
    },
  });
  assert.equal(badBatch.result.isError, true);
  assert.equal((connection.prepare("SELECT count(*) AS count FROM posts").get() as { count: number }).count, 0);

  const okBatch = await mcpCall("tools/call", {
    name: "schedule_post",
    arguments: {
      render_id: "r-used",
      title: "Batch post",
      description: "Desc",
      scheduled_at: futureAt,
      targets: [{ account_id: "acc-1" }, { account_id: "acc-2" }],
    },
  });
  assert.equal(okBatch.result.isError, false);
  assert.equal(okBatch.result.structuredContent.ids.length, 2);
  assert.equal(okBatch.result.structuredContent.status, "scheduled");
  assert.equal((connection.prepare("SELECT count(*) AS count FROM posts").get() as { count: number }).count, 2);
  const tiktokPost = connection.prepare("SELECT channels FROM posts WHERE account_id = 'acc-2'").get();
  assert.deepEqual(JSON.parse(String(tiktokPost?.channels)), [
    { id: "3", identifier: "tiktok", name: "TikTok", privacy_level: "PUBLIC_TO_EVERYONE" },
  ]);

  // sync_account rejects providers without channel sync
  const badSync = await mcpCall("tools/call", {
    name: "sync_account",
    arguments: { account_id: "acc-1" },
  });
  assert.equal(badSync.result.isError, true);
});

test("MCP sync_account refreshes channels on multi-channel provider", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-mcp-sync-"));
  const mockPath = path.join(directory, "mock.mjs");
  fs.writeFileSync(
    mockPath,
    `
    let reads = 0;
    const base = "https://schedulenchill.com/api";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = String(typeof input === "string" ? input : input.url);
      if (!url.startsWith(base)) return originalFetch(input, init);
      const accounts = [{ id: 1, platform: "youtube", account_name: "Studio", is_active: true }];
      if (++reads > 1) accounts.push({ id: 2, platform: "tiktok", account_name: "Work", is_active: true });
      return Promise.resolve(Response.json({
        accounts,
        summary: { total: accounts.length, ok: accounts.length, needs_reconnect: 0 },
      }));
    };
  `
  );
  const server = await startServer(directory, { NODE_OPTIONS: `--import=${pathToFileURL(mockPath).href}` });
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const reg = await (await server.request("/api/auth/register", "POST", "", {
    email: "mcpsync@example.test",
    password: "test-password",
  })).json();
  const { id: accountId } = await (await server.request("/api/accounts", "POST", reg.token, {
    provider: "schedule-n-chill",
    credentials: { api_key: "test-key" },
  })).json();
  const { token: mcpToken } = await (await server.request("/api/settings/mcp/tokens", "POST", reg.token, {
    label: "Sync Test",
  })).json();

  const syncResp = await server.request("/mcp", "POST", mcpToken, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "sync_account", arguments: { account_id: accountId } },
  });
  assert.equal(syncResp.status, 200);
  const syncJson = await syncResp.json();
  assert.equal(syncJson.result.isError, false);
  assert.equal(syncJson.result.structuredContent.ok, true);
  assert.deepEqual(
    syncJson.result.structuredContent.channels.map((ch: { id: string }) => ch.id),
    ["1", "2"]
  );
});

test("MCP update_post and REST PATCH /api/posts/:postId update scheduled posts in place", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-post-update-"));
  const server = await startServer(directory);
  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  connection.exec("PRAGMA busy_timeout = 5000");
  t.after(async () => {
    connection.close();
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const owner = await (await server.request("/api/auth/register", "POST", "", {
    email: "post-owner@example.test",
    password: "test-password",
  })).json();
  const other = await (await server.request("/api/auth/register", "POST", "", {
    email: "post-other@example.test",
    password: "test-password",
  })).json();
  const { token: mcpToken } = await (await server.request("/api/settings/mcp/tokens", "POST", owner.token, {
    label: "Post Update Test",
  })).json();
  const { token: otherMcpToken } = await (await server.request("/api/settings/mcp/tokens", "POST", other.token, {
    label: "Other User",
  })).json();

  const mcpCall = async (token: string, name: string, args: object) => {
    const resp = await server.request("/mcp", "POST", token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    assert.equal(resp.status, 200);
    return (await resp.json()).result;
  };

  const renderPath = path.join(directory, "render.mp4");
  fs.writeFileSync(renderPath, "mp4");
  connection.prepare(
    `INSERT INTO videos (id,user_id,title,duration,path,has_real_media,options,status,created_at)
     VALUES ('v1',?,'Source',60,?,1,'{}','ready',1)`
  ).run(owner.id, renderPath);
  connection.exec(`
    INSERT INTO clips (id,video_id,title,description,hashtags,start,end,score,reason,options,created_at)
    VALUES ('c1','v1','Clip 1','','',0,15,9,'','{}',1);
    INSERT INTO renders (id,clip_id,path,options,status,duration,size,created_at)
    VALUES ('r1','c1','${renderPath.replaceAll("'", "''")}','{}','completed',15,3,10),
           ('r2','c1','${renderPath.replaceAll("'", "''")}','{}','completed',15,3,11);
  `);

  const postizChannels = JSON.stringify([
    { id: "ch-fb", identifier: "facebook", name: "Page FB" },
    { id: "ch-ig", identifier: "instagram", name: "IG Profile" },
    { id: "ch-yt", identifier: "youtube", name: "YT Channel" },
  ]);
  const tiktokChannels = JSON.stringify([
    { id: "ch-tt", identifier: "tiktok", name: "TikTok Main", privacy_level: "PUBLIC_TO_EVERYONE" },
  ]);
  connection.prepare(
    `INSERT INTO accounts (id,user_id,provider,network,label,credentials,channels,created_at)
     VALUES ('acc-postiz',?,'postiz','facebook, instagram, youtube','Postiz','{"api_key":"k"}',?,1),
            ('acc-tiktok',?,'schedule-n-chill','tiktok','TikTok','{"api_key":"k"}',?,2),
            ('acc-hook',?,'webhook','webhook','Webhook','{"url":"https://example.test/hook"}',NULL,3)`
  ).run(owner.id, postizChannels, owner.id, tiktokChannels, owner.id);

  const t1 = Math.floor(Date.now() / 1000) + 3600;
  const t2 = t1 + 7200;
  const t3 = t1 + 10800;
  const allPostizChannels = JSON.stringify([
    { id: "ch-fb", identifier: "facebook", name: "Page FB" },
    { id: "ch-ig", identifier: "instagram", name: "IG Profile" },
    { id: "ch-yt", identifier: "youtube", name: "YT Channel" },
  ]);

  connection.prepare(
    `INSERT INTO posts (id,user_id,render_id,account_id,provider,network,channels,title,description,scheduled_at,status,created_at)
     VALUES ('p1',?,'r1','acc-postiz','postiz','facebook, instagram, youtube',?,'Post 1','Desc 1',?,'scheduled',1),
            ('p2',?,'r1','acc-postiz','postiz','facebook, instagram, youtube',?,'Post 2','Desc 2',?,'scheduled',2),
            ('p-tt',?,'r1','acc-tiktok','schedule-n-chill','tiktok',?,'TikTok Keep','Keep Desc',?,'scheduled',3),
            ('p-cancelled',?,'r1','acc-postiz','postiz','facebook',?,'Cancelled','Old',?,'cancelled',4),
            ('p-published',?,'r1','acc-postiz','postiz','facebook',?,'Published','Done',?,'published',5)`
  ).run(
    owner.id, allPostizChannels, t1,
    owner.id, allPostizChannels, t2,
    owner.id, tiktokChannels, t3,
    owner.id, allPostizChannels, t1,
    owner.id, allPostizChannels, t1
  );

  // Batch update via MCP removes YouTube while preserving each post's title, description, scheduled_at, and TikTok post
  const batchRes = await mcpCall(mcpToken, "update_post", {
    post_ids: ["p1", "p2"],
    channel_ids: ["ch-fb", "ch-ig"],
  });
  assert.equal(batchRes.isError, false);
  assert.equal(batchRes.structuredContent.updated_count, 2);
  const postsAfterBatch = batchRes.structuredContent.posts as Array<{
    id: string;
    title: string;
    description: string;
    scheduled_at: number;
    network: string;
    channels: Array<{ id: string }>;
  }>;
  assert.equal(postsAfterBatch[0].title, "Post 1");
  assert.equal(postsAfterBatch[0].description, "Desc 1");
  assert.equal(postsAfterBatch[0].scheduled_at, t1);
  assert.equal(postsAfterBatch[0].network, "facebook, instagram");
  assert.deepEqual(postsAfterBatch[0].channels.map((ch) => ch.id), ["ch-fb", "ch-ig"]);
  assert.equal(postsAfterBatch[1].title, "Post 2");
  assert.equal(postsAfterBatch[1].description, "Desc 2");
  assert.equal(postsAfterBatch[1].scheduled_at, t2);
  assert.deepEqual(postsAfterBatch[1].channels.map((ch) => ch.id), ["ch-fb", "ch-ig"]);

  const tiktokRow = connection.prepare("SELECT network, channels, scheduled_at FROM posts WHERE id = 'p-tt'").get() as {
    network: string;
    channels: string;
    scheduled_at: number;
  };
  assert.equal(tiktokRow.network, "tiktok");
  assert.equal(tiktokRow.scheduled_at, t3);
  assert.deepEqual(JSON.parse(tiktokRow.channels).map((ch: { id: string }) => ch.id), ["ch-tt"]);

  // Atomic rejection if any post in batch is not scheduled
  const atomicFail = await mcpCall(mcpToken, "update_post", {
    post_ids: ["p1", "p-cancelled"],
    title: "Should Not Apply",
  });
  assert.equal(atomicFail.isError, true);
  assert.equal((connection.prepare("SELECT title FROM posts WHERE id = 'p1'").get() as { title: string }).title, "Post 1");

  // Reject empty channel_ids
  const emptyChannelsMcp = await mcpCall(mcpToken, "update_post", {
    post_id: "p1",
    channel_ids: [],
  });
  assert.equal(emptyChannelsMcp.isError, true);

  // Single MCP update changes metadata, render_id, and scheduled_at while preserving channels
  const singleRes = await mcpCall(mcpToken, "update_post", {
    post_id: "p1",
    render_id: "r2",
    title: "Post 1 Edited",
    description: "Desc 1 Edited",
    scheduled_at: t1 + 600,
  });
  assert.equal(singleRes.isError, false);
  assert.equal(singleRes.structuredContent.post.render_id, "r2");
  assert.equal(singleRes.structuredContent.post.title, "Post 1 Edited");
  assert.equal(singleRes.structuredContent.post.description, "Desc 1 Edited");
  assert.equal(singleRes.structuredContent.post.scheduled_at, t1 + 600);
  assert.deepEqual(singleRes.structuredContent.post.channels.map((ch: { id: string }) => ch.id), ["ch-fb", "ch-ig"]);

  // Switching to a single-channel account via MCP clears channels
  const switchAccRes = await mcpCall(mcpToken, "update_post", {
    post_id: "p2",
    account_id: "acc-hook",
  });
  assert.equal(switchAccRes.isError, false);
  assert.equal(switchAccRes.structuredContent.post.provider, "webhook");
  assert.equal(switchAccRes.structuredContent.post.channels, undefined);

  // REST PATCH /api/posts/:postId updates channels & fields and validates errors
  const restOk = await server.request("/api/posts/p1", "PATCH", owner.token, {
    channel_ids: ["ch-fb"],
    title: "REST Updated",
    scheduled_at: null,
  });
  assert.equal(restOk.status, 200);
  const restBody = await restOk.json();
  assert.equal(restBody.title, "REST Updated");
  assert.equal(restBody.network, "facebook");
  assert.deepEqual(restBody.channels.map((ch: { id: string }) => ch.id), ["ch-fb"]);
  assert.ok(typeof restBody.scheduled_at === "number" && restBody.scheduled_at <= Math.floor(Date.now() / 1000) + 5);

  const restEmptyChannels = await server.request("/api/posts/p1", "PATCH", owner.token, { channel_ids: [] });
  assert.equal(restEmptyChannels.status, 400);

  const restBadTime = await server.request("/api/posts/p1", "PATCH", owner.token, { scheduled_at: "bad" });
  assert.equal(restBadTime.status, 400);
  assert.equal((await restBadTime.json()).code, "invalid_scheduled_at");

  const restCancelled = await server.request("/api/posts/p-cancelled", "PATCH", owner.token, { title: "No" });
  assert.equal(restCancelled.status, 400);
  assert.equal((await restCancelled.json()).code, "post_not_editable");

  const restPublished = await server.request("/api/posts/p-published", "PATCH", owner.token, { title: "No" });
  assert.equal(restPublished.status, 400);
  assert.equal((await restPublished.json()).code, "post_not_editable");

  // Ownership isolation
  assert.equal((await server.request("/api/posts/p1", "PATCH", other.token, { title: "Steal" })).status, 404);
  const deniedMcp = await mcpCall(otherMcpToken, "update_post", { post_id: "p1", title: "Steal" });
  assert.equal(deniedMcp.isError, true);
});


