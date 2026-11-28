import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

async function startServer(directory: string) {
  const child = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
    env: { ...process.env, CUTSO_DATA: directory, CUTSO_ALLOW_REGISTRATION: "1", PORT: "0" },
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

test("MCP tools expose updated clip/video options, smart_framing reset, and render_all_clips", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-mcp-tools-"));
  const server = await startServer(directory);
  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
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
  const tools = new Map<string, { inputSchema: { properties: Record<string, Record<string, unknown>> } }>(
    listed.result.tools.map((tool: { name: string; inputSchema: { properties: Record<string, Record<string, unknown>> } }) => [tool.name, tool])
  );

  const addVideoProps = tools.get("add_video_url")!.inputSchema.properties;
  assert.ok(addVideoProps.trim_start);
  assert.ok(addVideoProps.trim_end);
  assert.ok(addVideoProps.auto_render_on_ai);
  assert.ok(addVideoProps.caption_position);
  assert.ok(addVideoProps.smart_framing);

  const genClipsProps = tools.get("generate_clips_with_ai")!.inputSchema.properties;
  assert.ok(genClipsProps.trim_start);
  assert.ok(genClipsProps.trim_end);
  assert.ok(genClipsProps.auto_render_on_ai);

  const updateClipProps = tools.get("update_clip")!.inputSchema.properties;
  assert.deepEqual(updateClipProps.smart_framing.enum, ["default", "off", "auto"]);
  assert.deepEqual(updateClipProps.caption_position.enum, ["auto", "bottom", "center"]);

  assert.ok(tools.has("render_all_clips"));
  const renderAllProps = tools.get("render_all_clips")!.inputSchema.properties;
  assert.ok(renderAllProps.only_unrendered);
  assert.ok(renderAllProps.smart_framing);
  assert.ok(renderAllProps.caption_position);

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
});
