import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

async function startServer(directory: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
    env: { ...process.env, CUTSO_DATA: directory, CUTSO_ALLOW_REGISTRATION: "1", PORT: "0", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let diagnostic = "";
  child.stderr.on("data", (chunk) => { diagnostic += chunk; });
  const lines = createInterface({ input: child.stdout });
  child.once("exit", () => lines.close());
  for await (const line of lines) {
    const port = line.match(/Cutso listening on http:\/\/0\.0\.0\.0:(\d+)/)?.[1];
    if (port) {
      return {
        async request(route: string, method = "GET", token = "", body?: object | string, headers?: Record<string, string>) {
          return fetch(`http://127.0.0.1:${port}${route}`, {
            method,
            redirect: "manual",
            headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json", ...headers },
            body: typeof body === "string" ? body : body ? JSON.stringify(body) : undefined,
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

test("REST connects and syncs Schedule & Chill and schedules only the selected channels", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-schedule-api-"));
  const mockPath = path.join(directory, "mock-provider.mjs");
  fs.writeFileSync(mockPath, `
    const fetchOriginal = globalThis.fetch;
    const setIntervalOriginal = globalThis.setInterval;
    globalThis.setInterval = (fn, ms, ...args) => setIntervalOriginal(fn, ms === 5000 || ms === 30000 ? 100 : ms, ...args);
    let accountReads = 0;
    globalThis.fetch = (url, options) => {
      const base = "https://schedulenchill.com/api";
      if (url === "https://schedulenchill.com/mcp") {
        return Promise.resolve(Response.json({ result: { content: [{ text: JSON.stringify({
          account_id: 2, can_post: true, privacy_level_options: ["SELF_ONLY"],
        }) }] } }));
      }
      if (!String(url).startsWith(base)) return fetchOriginal(url, options);
      if (new Headers(options.headers).get("Authorization") !== "Bearer test-key") {
        return Promise.resolve(Response.json({}, { status: 401 }));
      }
      if (url === base + "/media") return Promise.resolve(Response.json({ id: 12 }, { status: 201 }));
      if (url === base + "/posts") {
        const post = JSON.parse(options.body);
        if (post.publish_now === true && String(post.account_ids) === "2" && String(post.media_ids) === "12" &&
            post.platform_options?.[0]?.account_id === 2 && post.platform_options[0].options.privacy_level === "SELF_ONLY") {
          return Promise.resolve(Response.json({ id: 99, status: "scheduled" }, { status: 201 }));
        }
        return Promise.resolve(Response.json({ message: "Unexpected post payload" }, { status: 422 }));
      }
      if (url === base + "/posts/99") {
        return Promise.resolve(Response.json({ id: 99, status: "published", socialAccounts: [
          { id: 2, pivot: { status: "published", platform_url: "https://example.test/post" } },
        ] }));
      }
      if (url !== base + "/accounts?per_page=200&page=1") throw new Error("Unexpected URL: " + url);
      const accounts = [{ id: 1, platform: "youtube", account_name: "Studio", is_active: true }];
      if (++accountReads > 1) accounts.push({ id: 2, platform: "tiktok", account_name: "Work", is_active: true });
      return Promise.resolve(Response.json({
        accounts,
        summary: { total: accounts.length, ok: accounts.length, needs_reconnect: 0 },
      }));
    };
  `);
  const server = await startServer(directory, { NODE_OPTIONS: `--import=${pathToFileURL(mockPath).href}` });
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const signup = await server.request("/api/auth/register", "POST", "", {
    email: "publisher@example.test", password: "test-password",
  });
  const { token, id: userId } = await signup.json();
  const provider = { provider: "schedule-n-chill", credentials: { api_key: "test-key" } };
  assert.equal((await server.request("/api/accounts", "POST", token, { ...provider, credentials: { api_key: "bad-key" } })).status, 400);
  const connect = await server.request("/api/accounts", "POST", token, provider);
  assert.equal(connect.status, 200);
  const { id, channels } = await connect.json();
  assert.deepEqual(channels.map((channel: { id: string }) => channel.id), ["1"]);
  const sync = await server.request(`/api/accounts/${id}/sync`, "POST", token);
  assert.equal(sync.status, 200);
  assert.deepEqual((await sync.json()).channels.map((channel: { id: string }) => channel.id), ["1", "2"]);
  const [account] = await (await server.request("/api/accounts", "GET", token)).json();
  assert.equal(account.label, "Schedule & Chill");
  assert.equal(account.network, "youtube, tiktok");
  assert.equal(account.credentials, undefined);

  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  t.after(() => connection.close());
  connection.prepare("INSERT INTO videos (id,user_id,has_real_media,options,status,created_at) VALUES ('v',?,0,'{}','ready',1)").run(userId);
  connection.exec(`INSERT INTO clips (id,video_id,title,description,hashtags,start,end,score,reason,created_at)
    VALUES ('c','v','Original','','',0,2,8,'',1);
    INSERT INTO renders (id,clip_id,options,status,created_at) VALUES ('r','c','{}','completed',1);`);
  const videoPath = path.join(directory, "clip.mp4");
  fs.writeFileSync(videoPath, "test video");
  connection.prepare("UPDATE renders SET path = ? WHERE id = 'r'").run(videoPath);
  const post = { render_id: "r", account_id: id, title: "Example", scheduled_at: Date.now() / 1000 + 3600 };
  const empty = await server.request("/api/posts", "POST", token, { ...post, channel_ids: [] });
  assert.equal(empty.status, 400);
  const options = await server.request(`/api/accounts/${id}/channels/2/tiktok-options`, "GET", token);
  assert.equal(options.status, 200);
  assert.deepEqual((await options.json()).privacy_levels, ["SELF_ONLY"]);
  const missingPrivacy = await server.request("/api/posts", "POST", token, { ...post, channel_ids: ["2"] });
  assert.equal(missingPrivacy.status, 400);
  const tiktokPrivacy = { tiktok_privacy: { "2": "SELF_ONLY" } };
  const scheduled = await server.request("/api/posts", "POST", token, { ...post, channel_ids: ["2"], ...tiktokPrivacy });
  assert.equal(scheduled.status, 200);
  const [saved] = await (await server.request("/api/posts", "GET", token)).json();
  assert.equal(saved.status, "scheduled");
  assert.deepEqual(saved.channels, [{ id: "2", identifier: "tiktok", name: "Work", privacy_level: "SELF_ONLY" }]);

  connection.prepare(`INSERT INTO accounts (id, user_id, provider, label, credentials, created_at)
    VALUES ('other-account', ?, 'webhook', 'Other', '{}', 1)`).run(userId);
  const targets = [{ account_id: id, channel_ids: ["2"], ...tiktokPrivacy }, { account_id: "other-account" }];
  const batch = { ...post, account_id: undefined, targets };
  const invalidBatch = await server.request("/api/posts", "POST", token, {
    ...batch, targets: [targets[0], { account_id: "missing-account" }],
  });
  assert.equal(invalidBatch.status, 404);
  assert.equal(connection.prepare("SELECT count(*) AS count FROM posts").get()?.count, 1);
  const scheduledBatch = await server.request("/api/posts", "POST", token, batch);
  assert.equal(scheduledBatch.status, 200);
  assert.equal((await scheduledBatch.json()).ids.length, 2);

  const publish = await server.request("/api/posts", "POST", token, { ...post, scheduled_at: null, channel_ids: ["2"], ...tiktokPrivacy });
  assert.equal(publish.status, 200);
  const { id: publishId } = await publish.json();
  const deadline = Date.now() + 5000;
  let delivery;
  do {
    const posts = await (await server.request("/api/posts", "GET", token)).json();
    delivery = posts.find((entry: { id: string }) => entry.id === publishId);
    if (delivery.status === "published" || delivery.status === "failed") break;
    await delay(50);
  } while (Date.now() < deadline);
  assert.equal(delivery.status, "published", delivery.error);
  assert.equal(JSON.parse(delivery.result).url, "https://example.test/post");

  connection.prepare("UPDATE posts SET status = 'failed', error = ? WHERE id = ?")
    .run("Work: Delivery failed", publishId);
  const recovered = connection.prepare("SELECT status, error FROM posts WHERE id = ?");
  const recoveryDeadline = Date.now() + 5000;
  while (recovered.get(publishId)?.status === "failed" && Date.now() < recoveryDeadline) await delay(50);
  assert.equal(recovered.get(publishId)?.status, "published");
  assert.equal(recovered.get(publishId)?.error, null);
});

test("the exports filter includes downloads, published posts and scheduled posts", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-exports-"));
  const server = await startServer(directory);
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const { id, token } = await (await server.request("/api/auth/register", "POST", "", {
    email: "exports@example.test", password: "test-password",
  })).json();
  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  try {
    const file = path.join(directory, "renders", "test.mp4");
    fs.writeFileSync(file, "test media");
    connection.prepare("INSERT INTO videos (id,user_id,has_real_media,options,status,created_at) VALUES ('v',?,0,'{}','ready',1)").run(id);
    connection.exec(`INSERT INTO clips (id,video_id,title,description,hashtags,start,end,score,reason,created_at)
      VALUES ('c','v','Export','','',0,2,8,'',1)`);
    const saveRender = connection.prepare(
      "INSERT INTO renders (id,clip_id,path,options,status,created_at) VALUES (?,'c',?,'{}','completed',?)"
    );
    const savePost = connection.prepare(`INSERT INTO posts
      (id,user_id,render_id,account_id,provider,network,title,description,scheduled_at,status,created_at)
      VALUES (?,?,?,'account','webhook','webhook','','',?,?,1)`);
    for (const [index, status] of ["download", "published", "scheduled", "failed", "unused"].entries()) {
      saveRender.run(status, file, index);
      if (status !== "download" && status !== "unused") {
        savePost.run(status, id, status, Date.now() / 1000 + 3600, status);
      }
    }
    const list = async (query = "") => {
      const response = await server.request("/api/renders" + query, "GET", token);
      assert.equal(response.status, 200);
      return (await response.json()).map((render: { id: string }) => render.id);
    };
    assert.deepEqual(await list(), ["unused", "failed", "scheduled", "published", "download"]);
    const fileRoute = "/api/renders/download/file";
    assert.equal(await (await server.request(fileRoute, "GET", token)).text(), "test media");
    assert.equal((await server.request(fileRoute + "?download=true", "HEAD", token)).status, 200);
    assert.deepEqual(await list("?scope=used"), ["scheduled", "published"]);
    const attachment = await server.request(fileRoute + "?download=true", "GET", token);
    assert.match(attachment.headers.get("content-disposition") || "", /^attachment/);
    assert.equal(await attachment.text(), "test media");
    assert.deepEqual(await list("?scope=used"), ["scheduled", "published", "download"]);
  } finally {
    connection.close();
  }
});

test("REST and MCP persist edits, enforce access and report write failures", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-api-"));
  let server = await startServer(directory);
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const accounts = await Promise.all(["one", "two"].map(async (name) => {
    const response = await server.request("/api/auth/register", "POST", "", {
      email: name + "@example.test", password: "test-password", role: "admin",
    });
    assert.equal(response.status, 200);
    return response.json();
  }));
  assert.deepEqual(accounts.map((account) => account.role).sort(), ["admin", "user"]);
  const admin = accounts.find((account) => account.role === "admin");
  const user = accounts.find((account) => account.role === "user");
  assert.equal((await server.request("/api/admin/overview", "GET", user.token)).status, 403);
  const initialOverview = await server.request("/api/admin/overview", "GET", admin.token);
  assert.equal(initialOverview.status, 200);
  assert.equal((await initialOverview.json()).smart_framing_engine, "pyautoflip");
  const framingPath = "/api/admin/smart-framing";
  assert.equal((await server.request(framingPath, "PUT", user.token, { engine: "pyautoflip" })).status, 403);
  assert.equal((await server.request(framingPath, "PUT", admin.token, { engine: "unknown" })).status, 400);
  assert.equal((await server.request(framingPath, "PUT", admin.token, { engine: "autocrop-vertical" })).status, 400);
  for (const engine of ["builtin", "pyautoflip"]) {
    const response = await server.request(framingPath, "PUT", admin.token, { engine });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { engine });
  }

  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  t.after(() => connection.close());
  connection.prepare("INSERT INTO videos (id,user_id,has_real_media,options,status,created_at) VALUES ('v',?,0,'{}','ready',1)").run(admin.id);
  connection.exec(`INSERT INTO clips (id,video_id,title,description,hashtags,start,end,score,reason,created_at)
    VALUES ('c','v','Original','','',0,2,8,'',1)`);
  assert.deepEqual(await (await server.request("/api/videos", "GET", user.token)).json(), []);
  assert.equal((await server.request("/api/clips/c", "PATCH", user.token, { title: "Denied" })).status, 404);
  assert.equal((await server.request("/api/clips/c", "PATCH", admin.token, { title: "REST edit" })).status, 200);
  assert.equal(connection.prepare("SELECT title FROM clips").get()?.title, "REST edit");
  const sourceUrl = "https://www.youtube.com/watch?v=cachetest01";
  const sourcePath = path.join(directory, "source.mp4");
  fs.writeFileSync(sourcePath, Buffer.alloc(4096));
  connection.prepare("UPDATE videos SET source_url = ?, path = ?, has_real_media = 1, youtube_id = 'cachetest01', audio_selection = 'original' WHERE id = 'v'")
    .run(sourceUrl, sourcePath);
  const probe = await server.request("/api/videos/probe", "POST", admin.token, { url: "https://youtu.be/cachetest01?si=tracking" });
  assert.deepEqual(await probe.json(), { video_id: "v", reused: true });
  const repeated = await server.request("/api/videos", "POST", admin.token, { url: sourceUrl });
  assert.deepEqual(await repeated.json(), { video_id: "v", job_id: null, reused: true });
  assert.equal(connection.prepare("SELECT count(*) AS count FROM videos").get()?.count, 1);

  const tokenResponse = await server.request("/api/settings/mcp/tokens", "POST", admin.token, { label: "Test" });
  const { token } = await tokenResponse.json();
  const mcpEdit = async (title: string) => (await server.request("/mcp", "POST", token, {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_clip", arguments: { clip_id: "c", title } },
  })).json();
  assert.equal((await mcpEdit("MCP edit")).result.structuredContent.title, "MCP edit");

  connection.exec("INSERT INTO renders (id, clip_id, options, status, created_at) VALUES ('r','c','{}','completed',1)");
  connection.prepare(`INSERT INTO posts (id,user_id,render_id,account_id,provider,network,title,description,scheduled_at,status,created_at)
    VALUES ('p',?,'r','account','webhook','test','Post','',1,'published',1)`).run(admin.id);
  const otherTokenResponse = await server.request("/api/settings/mcp/tokens", "POST", user.token, { label: "Other" });
  const { token: otherToken } = await otherTokenResponse.json();
  const tool = async (name: string, field: string, value: string) => {
    const reply = await server.request("/mcp", "POST", otherToken, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { [field]: value } },
    });
    return (await reply.json()).result;
  };
  for (const [name, field, id] of [
    ["get_video_config_and_transcript", "video_id", "v"],
    ["delete_clip", "clip_id", "c"],
    ["get_render_status", "render_id", "r"],
    ["delete_post", "post_id", "p"],
  ]) {
    const denied = await tool(name, field, id);
    assert.equal(denied.isError, true);
    assert.deepEqual(denied, await tool(name, field, "missing"));
  }

  connection.exec("CREATE TRIGGER reject_edit BEFORE UPDATE ON clips BEGIN SELECT RAISE(ABORT, 'forced write error'); END");
  assert.equal((await server.request("/api/clips/c", "PATCH", admin.token, { title: "Failed" })).ok, false);
  assert.equal((await mcpEdit("Failed")).result.isError, true);
  connection.exec("DROP TRIGGER reject_edit");
  await server.stop();
  server = await startServer(directory);
  const restored = await server.request("/api/videos/v", "GET", admin.token);
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).clips[0].title, "MCP edit");
  const overview = await (await server.request("/api/admin/overview", "GET", admin.token)).json();
  assert.equal(overview.smart_framing_engine, "pyautoflip");

});

test("profile edits are private, persist, and rotate web sessions when credentials change", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-profile-"));
  const server = await startServer(directory);
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const password = "test-password";
  const email = "profile@example.test";
  const otherEmail = "other@example.test";
  const register = async (email: string) => {
    const response = await server.request("/api/auth/register", "POST", "", { email, password });
    assert.equal(response.status, 200);
    return response.json();
  };
  await register(otherEmail);
  const owner = await register(email);
  const login = (email: string, password: string) =>
    server.request("/api/auth/login", "POST", "", { email, password });
  const otherSession = await (await login(email, password)).json();
  const profile = "/api/profile";
  const update = (body: object, token = owner.token) => server.request(profile, "PATCH", token, body);

  assert.equal((await server.request(profile)).status, 401);
  assert.equal((await server.request(profile, "PATCH", "", { display_name: "Denied" })).status, 401);
  const response = await server.request(profile, "GET", owner.token);
  assert.match(response.headers.get("cache-control") || "", /no-store/);
  const initial = await response.json();
  assert.deepEqual(Object.keys(initial).sort(), ["created_at", "display_name", "email", "id", "role"]);
  assert.equal(initial.display_name, "");

  const rename = await update({ display_name: "  Pine Studio  ", role: "admin", id: owner.id - 1 });
  assert.equal(rename.status, 200);
  assert.deepEqual(await rename.json(), { ...initial, display_name: "Pine Studio" });
  const me = await server.request("/api/me", "GET", owner.token);
  assert.equal((await me.json()).display_name, "Pine Studio");
  const freshLogin = await login(email, password);
  assert.equal((await freshLogin.json()).display_name, "Pine Studio");
  assert.equal((await server.request(profile, "GET", otherSession.token)).status, 200);
  assert.equal((await update({ display_name: "x".repeat(81) })).status, 400);
  assert.equal((await update({ email: "invalid", current_password: password })).status, 400);
  assert.equal((await update({ email: otherEmail, current_password: password })).status, 409);
  const denied = await update({ email: "new@example.test", current_password: "wrong" });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, "profile_incorrect_password");

  const updatedResponse = await update({ email: " New@example.test ", current_password: password });
  assert.equal(updatedResponse.status, 200);
  assert.match(updatedResponse.headers.get("set-cookie") || "", /cutso_session=cs_/);
  const updated = await updatedResponse.json();
  assert.equal(updated.email, "new@example.test");
  assert.equal(updated.display_name, "Pine Studio");
  for (const token of [owner.token, otherSession.token]) {
    assert.equal((await server.request(profile, "GET", token)).status, 401);
  }
  assert.equal((await login(email, password)).status, 401);
  assert.equal((await update({ new_password: "short", current_password: password }, updated.token)).status, 400);

  const passwordResponse = await update({ new_password: "new-test-password", current_password: password }, updated.token);
  assert.equal(passwordResponse.status, 200);
  const changed = await passwordResponse.json();
  assert.equal((await server.request(profile, "GET", updated.token)).status, 401);
  assert.equal((await login(updated.email, password)).status, 401);
  assert.equal((await login(updated.email, "new-test-password")).status, 200);
  const saved = await (await server.request(profile, "GET", changed.token)).json();
  assert.deepEqual(saved, { ...initial, email: updated.email, display_name: "Pine Studio" });
});

test("self-deletion verifies the password, removes owned data, and protects the last administrator", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-delete-account-"));
  const server = await startServer(directory);
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const password = "test-password";
  const register = async (email: string) => {
    const response = await server.request("/api/auth/register", "POST", "", { email, password });
    assert.equal(response.status, 200);
    return response.json();
  };
  const admin = await register("admin@example.test");
  const owner = await register("delete@example.test");
  const login = await server.request("/api/auth/login", "POST", "", { email: owner.email, password });
  const otherSession = await login.json();
  const remove = (token: string, current_password: string) =>
    server.request("/api/profile", "DELETE", token, { current_password });

  assert.equal((await remove("", password)).status, 401);
  const adminDelete = await remove(admin.token, password);
  assert.equal(adminDelete.status, 400);
  assert.equal((await adminDelete.json()).code, "profile_last_admin");
  const denied = await remove(owner.token, "wrong");
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, "profile_incorrect_password");

  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  try {
    connection.prepare("INSERT INTO videos (id,user_id,has_real_media,options,status,created_at) VALUES ('owned',?,0,'{}','ready',1)").run(owner.id);
    const tokenResponse = await server.request("/api/settings/mcp/tokens", "POST", owner.token, { label: "Test" });
    assert.equal(tokenResponse.status, 200);
    const deleted = await remove(owner.token, password);
    assert.equal(deleted.status, 200);
    assert.match(deleted.headers.get("set-cookie") || "", /cutso_session=;/);
    assert.deepEqual(await deleted.json(), { ok: true });
    assert.equal(connection.prepare("SELECT id FROM users WHERE id = ?").get(owner.id), undefined);
    for (const table of ["videos", "sessions", "mcp_tokens"]) {
      assert.equal(connection.prepare(`SELECT user_id FROM ${table} WHERE user_id = ?`).get(owner.id), undefined);
    }
    for (const token of [owner.token, otherSession.token]) {
      assert.equal((await server.request("/api/profile", "GET", token)).status, 401);
    }
    assert.equal((await server.request("/api/profile", "GET", admin.token)).status, 200);
  } finally {
    connection.close();
  }
});

test("upgrading a version 4 database supports paid roles without granting admin access", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-paid-role-"));
  let server = await startServer(directory);
  t.after(async () => {
    if (server) await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const register = async (email: string) => {
    const response = await server.request("/api/auth/register", "POST", "", { email, password: "test-password" });
    assert.equal(response.status, 200);
    return response.json();
  };
  const admin = await register("admin@example.test");
  const user = await register("user@example.test");
  const manual = await (await server.request("/api/settings/mcp/tokens", "POST", admin.token, { label: "Manual client" })).json();
  const legacy = await (await server.request("/api/settings/mcp/tokens", "POST", admin.token, { label: "OAuth: Legacy client" })).json();
  await server.stop();

  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  try {
    connection.exec(`
      CREATE TABLE users_v4 (
        id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
        created_at REAL NOT NULL, display_name TEXT, credentials_updated_at INTEGER
      ) STRICT;
      INSERT INTO users_v4 SELECT * FROM users;
      DROP TABLE users;
      ALTER TABLE users_v4 RENAME TO users;
      UPDATE users SET display_name = 'Saved name' WHERE role = 'user';
      UPDATE sqlite_sequence SET seq = 20 WHERE name = 'users';
      ALTER TABLE site_settings DROP COLUMN smart_framing_engine;
      ALTER TABLE videos DROP COLUMN audio_language;
      ALTER TABLE videos DROP COLUMN audio_selection;
      ALTER TABLE videos DROP COLUMN shareable_source;
      DROP INDEX videos_youtube_id;
      ALTER TABLE videos DROP COLUMN youtube_id;
      ALTER TABLE transcripts DROP COLUMN shareable;
      ALTER TABLE mcp_tokens DROP COLUMN expires_at;
      ALTER TABLE mcp_tokens DROP COLUMN oauth_client_id;
      ALTER TABLE mcp_tokens DROP COLUMN oauth_scope;
      ALTER TABLE oauth_clients DROP COLUMN scope;
      DROP INDEX oauth_client_registration_expiry;
      ALTER TABLE oauth_clients DROP COLUMN automatic_registration;
      ALTER TABLE oauth_clients DROP COLUMN registration_expires_at;
      ALTER TABLE site_settings DROP COLUMN oauth_registration;
      ALTER TABLE renders DROP COLUMN downloaded_at;
      PRAGMA user_version = 4;
    `);
  } finally {
    connection.close();
  }

  server = await startServer(directory);
  assert.equal((await server.request("/mcp", "GET", manual.token)).status, 200);
  assert.equal((await server.request("/mcp", "GET", legacy.token)).status, 401);
  const rolePath = `/api/admin/users/${user.id}/role`;
  assert.equal((await server.request(rolePath, "PATCH", user.token, { role: "paid" })).status, 403);
  const update = await server.request(rolePath, "PATCH", admin.token, { role: "paid" });
  assert.equal(update.status, 200);
  assert.equal((await update.json()).role, "paid");
  const profile = await (await server.request("/api/profile", "GET", user.token)).json();
  assert.equal(profile.role, "paid");
  assert.equal(profile.display_name, "Saved name");
  assert.equal((await server.request("/api/admin/overview", "GET", user.token)).status, 403);
  assert.equal((await server.request(`/api/admin/users/${admin.id}/role`, "PATCH", admin.token, { role: "paid" })).status, 400);
  const next = await register("next@example.test");
  assert.equal(next.id, 21);
  assert.equal(next.role, "user");
});

test("admin overview paginates 1,172 users and clamps a page after removals", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-admin-users-"));
  const server = await startServer(directory);
  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  t.after(async () => {
    connection.close();
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const registration = await server.request("/api/auth/register", "POST", "", {
    email: "admin@example.test", password: "test-password",
  });
  assert.equal(registration.status, 200);
  const { id, token } = await registration.json();
  connection.exec(`
    WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 1171)
    INSERT INTO users (email, password_hash, created_at)
    SELECT 'user-' || n || '@example.test', 'unused', n FROM sequence;
  `);
  connection.prepare("INSERT INTO videos (id,user_id,has_real_media,options,status,created_at) VALUES ('v',?,0,'{}','ready',1)").run(id);

  const overview = async (query = "") => {
    const response = await server.request("/api/admin/overview" + query, "GET", token);
    assert.equal(response.status, 200);
    return response.json();
  };

  const first = await overview();
  assert.deepEqual(first.users_pagination, { page: 1, page_size: 50, total: 1172, total_pages: 24 });
  assert.equal(first.users.length, 50);
  assert.equal(first.users[0].id, id);
  assert.equal(first.users[0].videos_count, 1);
  assert.equal(first.users[0].accounts_count, 0);

  const second = await overview("?users_page=2");
  assert.equal(second.users_pagination.page, 2);
  assert.equal(second.users.length, 50);
  assert.equal(second.users[0].id, first.users.at(-1).id + 1);
  assert.equal((await overview("?users_page=-1")).users_pagination.page, 1);

  const usersPage = async (query: string) => {
    const response = await server.request("/api/admin/users?" + query, "GET", token);
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await server.request("/api/admin/users", "GET")).status, 401);
  const matches = await usersPage("search=USER-11&role=user&page=2");
  assert.equal(matches.total_users, 1172);
  assert.deepEqual(matches.users_pagination, { page: 2, page_size: 50, total: 83, total_pages: 2 });
  assert.equal(matches.users.length, 33);
  assert.ok(matches.users.every((user: { email: string; role: string }) =>
    user.email.startsWith("user-11") && user.role === "user"
  ));
  assert.equal((await usersPage("role=admin")).users[0].id, id);
  assert.deepEqual((await usersPage("search=USER-11&role=admin")).users, []);
  assert.deepEqual((await usersPage("search=%25")).users, []);

  const last = await overview("?users_page=99");
  assert.equal(last.users_pagination.page, 24);
  assert.equal(last.users.length, 22);
  connection.prepare("DELETE FROM users WHERE id >= ?").run(last.users[0].id);
  const afterRemoval = await overview("?users_page=24");
  assert.deepEqual(afterRemoval.users_pagination, { page: 23, page_size: 50, total: 1150, total_pages: 23 });
  assert.equal(afterRemoval.users.length, 50);
});

test("admin queue filters and paginates across users and rejects stale cancellations", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-admin-queue-"));
  let server = await startServer(directory);
  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  t.after(async () => {
    connection.close();
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const register = async (email: string) => (await server.request("/api/auth/register", "POST", "", {
    email, password: "test-password",
  })).json();
  const admin = await register("admin@example.test");
  const owner = await register("owner@example.test");
  connection.prepare(`INSERT INTO videos
    (id,user_id,title,has_real_media,options,status,created_at,active_job_id,previous_status)
    VALUES ('v',?,'Source',1,'{}','transcribing',1,'j','ready')`).run(owner.id);
  connection.prepare(`INSERT INTO jobs
    (id,kind,payload,user_id,status,progress,created_at,updated_at)
    VALUES ('j','analyze','{"video_id":"v"}',?,'running',50,1,1)`).run(owner.id);
  connection.exec(`
    INSERT INTO transcripts (video_id,language,duration,source,segments)
    VALUES ('v','pt',2,'manual','[]');
    INSERT INTO clips (id,video_id,title,description,hashtags,start,end,score,reason,created_at)
    VALUES ('c','v','Highlights','','',0,2,8,'',1);
    WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 51)
    INSERT INTO renders (id,clip_id,options,status,created_at)
    SELECT 'r' || n, 'c', '{}', 'queued', n FROM sequence;
  `);
  const url = "/api/admin/queue";
  assert.equal((await server.request(url, "GET", owner.token)).status, 403);
  const query = async (params = "") => {
    const response = await server.request(url + params, "GET", admin.token);
    assert.equal(response.status, 200);
    return response.json();
  };
  const last = await query("?search=OWNER&stage=render&status=queued&page=2");
  assert.equal(last.total, 51);
  assert.equal(last.total_pages, 2);
  assert.equal(last.items.length, 1);
  assert.equal(last.items[0].email, "owner@example.test");
  assert.equal(last.items[0].title, "Highlights");
  assert.equal((await query("?search=Missing")).total, 0);
  assert.equal((await query("?search=source&stage=transcribe")).items[0].job_id, "j");

  const cancel = "/api/videos/v/cancel";
  assert.equal((await server.request(cancel, "POST", owner.token)).status, 409);
  assert.equal((await server.request(cancel, "POST", admin.token, { job_id: "stale" })).status, 409);
  assert.equal((await server.request(cancel, "POST", admin.token, { job_id: "j" })).status, 200);
  assert.equal(connection.prepare("SELECT status FROM videos WHERE id = 'v'").get()?.status, "ready");
  assert.equal(connection.prepare("SELECT status FROM jobs WHERE id = 'j'").get()?.status, "cancelled");
  assert.equal(connection.prepare("SELECT language FROM transcripts WHERE video_id = 'v'").get()?.language, "pt");
  assert.equal((await query("?stage=transcribe")).total, 0);
  assert.equal((await server.request("/api/renders/r51/cancel", "POST", admin.token, { job_id: null })).status, 200);
  assert.equal((await query("?stage=render")).total, 50);
  connection.exec("DELETE FROM renders");
  await server.stop();
  server = await startServer(directory);
  assert.equal((await query("?stage=transcribe")).total, 0);
});

test("OAuth restricts registration, callbacks, browser origins, PKCE, and token scope", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-oauth-"));
  const origin = "https://cutso.example.test";
  const callback = "https://client.example.test/callback";
  const registrationToken = "test-registration-secret-with-enough-entropy";
  const server = await startServer(directory, {
    CUTSO_PUBLIC_URL: origin,
    CUTSO_OAUTH_REDIRECT_URIS: callback,
    CUTSO_OAUTH_REGISTRATION_TOKEN: registrationToken,
    CUTSO_OAUTH_ALLOW_OFFLINE_ACCESS: "1",
  });
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const login = await server.request("/api/auth/register", "POST", "", {
    email: "oauth@example.test", password: "test-password",
  });
  const { token: session } = await login.json();
  const registration = { client_name: "Approved Client", redirect_uris: [callback] };
  assert.equal((await server.request("/register", "POST", "", registration)).status, 401);
  assert.equal((await server.request("/register", "POST", session, registration)).status, 401);
  assert.equal((await server.request("/register", "POST", registrationToken, {
    ...registration, redirect_uris: [callback + "/other"],
  })).status, 400);
  assert.equal((await server.request("/register", "POST", registrationToken, {
    ...registration, scope: "mcp:tools offline_access",
  })).status, 400);

  const otherOrigin = "https://browser.example.test";
  assert.equal((await server.request("/register", "POST", registrationToken, registration, { origin: otherOrigin })).status, 403);
  for (const route of ["/register", "/token"]) {
    const denied = await server.request(route, "OPTIONS", "", undefined, { origin: otherOrigin });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
    assert.match(denied.headers.get("vary") ?? "", /Origin/);
    const allowed = await server.request(route, "OPTIONS", "", undefined, { origin });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get("access-control-allow-origin"), origin);
  }
  const discovery = await server.request("/.well-known/oauth-authorization-server");
  assert.equal(discovery.headers.get("access-control-allow-origin"), "*");
  assert.equal((await discovery.json()).registration_endpoint, origin + "/register");

  const register = await server.request("/register", "POST", registrationToken, registration);
  assert.equal(register.status, 201);
  const client = await register.json();
  assert.deepEqual(client.grant_types, ["authorization_code"]);
  assert.equal(client.scope, "mcp:tools mcp:resources");

  const verifier = "a".repeat(43);
  const authorization = {
    response_type: "code", redirect_uri: callback, client_id: client.client_id,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", scope: "mcp:resources",
  };
  const consent = (body: object) => server.request("/api/oauth/approve", "POST", session, body);
  for (const invalid of [
    { client_id: "missing" }, { redirect_uri: callback + "/other" },
    { code_challenge: "" }, { code_challenge_method: "plain" },
    { scope: "mcp:resources offline_access" },
  ]) {
    assert.equal((await consent({ ...authorization, ...invalid })).status, 400);
  }
  const approved = await consent(authorization);
  assert.equal(approved.status, 200);
  const code = new URL((await approved.json()).redirect_to).searchParams.get("code");
  assert.ok(code);
  const exchange = { grant_type: "authorization_code", redirect_uri: callback, client_id: client.client_id, code };
  assert.equal((await server.request("/token", "POST", "", exchange)).status, 400);
  assert.equal((await server.request("/token", "POST", "", { ...exchange, code_verifier: "b".repeat(43) })).status, 400);
  const validExchange = { ...exchange, code_verifier: verifier };
  assert.equal((await server.request("/token", "POST", "", validExchange, { origin: otherOrigin })).status, 403);
  const issued = await server.request("/token", "POST", "", validExchange);
  assert.equal(issued.status, 200);
  assert.equal(issued.headers.get("access-control-allow-origin"), null);
  const access = await issued.json();
  assert.equal(access.refresh_token, undefined);
  assert.equal(access.expires_in, 3600);
  assert.equal(access.scope, "mcp:resources");
  assert.equal((await server.request("/token", "POST", "", validExchange)).status, 400);

  const call = (token: string, method: string) => server.request("/mcp", "POST", token, { jsonrpc: "2.0", id: 1, method });
  assert.equal((await call(access.access_token, "resources/list")).status, 200);
  assert.equal((await call(access.access_token, "tools/list")).status, 403);

  const offline = await (await server.request("/register", "POST", registrationToken, {
    ...registration, scope: "mcp:resources offline_access", grant_types: ["authorization_code", "refresh_token"],
  })).json();
  const offlineApproved = await consent({ ...authorization, client_id: offline.client_id, scope: offline.scope });
  assert.equal(offlineApproved.status, 200);
  const offlineCode = new URL((await offlineApproved.json()).redirect_to).searchParams.get("code");
  const offlineAccess = await (await server.request("/token", "POST", "", {
    ...validExchange, client_id: offline.client_id, code: offlineCode,
  })).json();
  assert.ok(offlineAccess.refresh_token);
  const refresh = { grant_type: "refresh_token", refresh_token: offlineAccess.refresh_token };
  assert.equal((await server.request("/token", "POST", "", refresh)).status, 401);
  const rotated = await server.request("/token", "POST", "", { ...refresh, client_id: offline.client_id });
  assert.equal(rotated.status, 200);
  assert.notEqual((await rotated.json()).refresh_token, offlineAccess.refresh_token);
  assert.equal((await call(offlineAccess.access_token, "resources/list")).status, 401);
  assert.equal((await server.request("/token", "POST", "", { ...refresh, client_id: offline.client_id })).status, 400);
});

test("settings reject markup and media endpoints reject unapproved URL destinations", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-request-validation-"));
  const server = await startServer(directory, { CUTSO_VIDEO_HOSTS: "", CUTSO_OAUTH_REGISTRATION_TOKEN: "" });
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const account = await server.request("/api/auth/register", "POST", "", {
    email: "settings@example.test", password: "test-password",
  });
  const { token: session } = await account.json();
  const settings = "/api/settings/ai";
  const valid = { provider: "gemini", api_key: "test-api-key-with-sufficient-length", model: "gemini-4-hydrogen" };
  const save = await server.request(settings, "PUT", session, valid);
  assert.equal(save.status, 200);
  assert.equal(save.headers.get("x-content-type-options"), "nosniff");
  const savedBody = await save.text();
  assert.ok(!savedBody.includes(valid.api_key));
  const markup = "<sample>invalid</sample>";
  for (const update of [
    { model: markup }, { provider: markup }, { api_key: markup },
    { provider: "custom", base_url: "https://api.example.test/" + markup },
  ]) {
    const rejected = await server.request(settings, "PUT", session, { ...valid, ...update });
    assert.equal(rejected.status, 400);
    assert.ok(!(await rejected.text()).includes(markup));
  }
  assert.equal((await (await server.request(settings, "GET", session)).json()).model, valid.model);

  const tokenPath = "/api/settings/mcp/tokens";
  assert.equal((await server.request(tokenPath, "POST", session, { label: markup })).status, 400);
  const issued = await server.request(tokenPath, "POST", session, { label: "Editor & Studio" });
  assert.equal(issued.status, 200);
  const tokenBody = await issued.text();
  assert.match(tokenBody, /Editor \\u0026 Studio/);
  const { token } = JSON.parse(tokenBody);
  const url = "https://unapproved.example.test/video.mp4";
  assert.equal((await server.request("/api/videos/probe", "POST", session, { url })).status, 400);
  assert.equal((await server.request("/api/videos", "POST", session, { url })).status, 400);
  const mcp = await server.request("/mcp", "POST", token, {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_video_url", arguments: { url } },
  });
  assert.equal((await mcp.json()).result.isError, true);
  assert.equal((await server.request("/api/admin/overview", "GET", token)).status, 401);
});

test("production bootstrap limits disclosure and HTTP responses enforce security headers", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-production-http-"));
  const server = await startServer(directory, {
    CUTSO_FRAME_ANCESTORS: "https://embed.example.test/, https://*.example.test, http://insecure.example.test",
    CUTSO_POT_PROVIDER_URL: "",
    CUTSO_MAINTENANCE: "0",
  });
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const anonymous = await server.request("/api/config");
  assert.deepEqual(await anonymous.json(), { registration_open: true, maintenance_mode: false });
  assert.match(anonymous.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(anonymous.headers.get("strict-transport-security"), null);
  assert.equal((await server.request("/api/providers")).status, 401);

  const signup = await server.request("/api/auth/register", "POST", "", {
    email: "production@example.test", password: "test-password",
  });
  const { token } = await signup.json();
  const config = await server.request("/api/config", "GET", token);
  const { ai_configured, youtube_ready, ...publicConfig } = await config.json();
  assert.equal(typeof ai_configured, "boolean");
  assert.equal(typeof youtube_ready, "boolean");
  assert.deepEqual(publicConfig, { registration_open: true, maintenance_mode: false });

  const providerResponse = await server.request("/api/providers", "GET", token);
  assert.equal(providerResponse.status, 200);
  assert.match(providerResponse.headers.get("cache-control") ?? "", /no-store/);
  const providers = await providerResponse.json();
  const postiz = providers.find((provider: { id: string }) => provider.id === "postiz");
  assert.ok(postiz.fields.some((field: { help: string }) => field.help.includes("https://postiz.example.com/")));

  for (const route of ["/", "/api/config", "/api/providers", "/missing-page"]) {
    const response = await server.request(route, "GET", "", undefined, {
      accept: "text/html", "x-forwarded-proto": "https",
    });
    assert.equal(response.headers.get("x-powered-by"), null);
    assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("strict-transport-security"), "max-age=31536000");
    const policy = response.headers.get("content-security-policy") ?? "";
    assert.match(policy, /script-src 'self';/);
    assert.match(policy, /frame-ancestors 'self' https:\/\/embed\.example\.test$/);
    if (route === "/missing-page") {
      assert.equal(response.status, 404);
      assert.match(await response.text(), /<script src="\/error-page\.js"><\/script>/);
    }
  }

  const marker = "private-test-marker";
  const invalidJson = await server.request("/api/auth/register", "POST", "", marker);
  assert.equal(invalidJson.status, 400);
  assert.deepEqual(await invalidJson.json(), { detail: "Invalid request body." });
  const mcp = await (await server.request("/api/settings/mcp/tokens", "POST", token, { label: "Parser test" })).json();
  const invalidMcpOption = await server.request("/mcp", "POST", mcp.token, {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "add_video_url", arguments: { url: "https://www.youtube.com/watch?v=abcdefghijk", selection: marker },
    },
  });
  const errorBody = await invalidMcpOption.text();
  assert.match(errorBody, /Selection must be manual or ai\./);
  assert.ok(!errorBody.includes(marker));
});

test("admin OAuth policy controls discovery and new grants while preserving previously authorized access", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-oauth-policy-"));
  const origin = "https://cutso.example.test";
  const approvedCallback = "https://approved.example.test/callback";
  const publicCallback = "https://client.example.test/oauth/callback";
  const config = {
    CUTSO_PUBLIC_URL: origin,
    CUTSO_OAUTH_REDIRECT_URIS: approvedCallback,
    CUTSO_OAUTH_REGISTRATION_TOKEN: "",
    CUTSO_OAUTH_ALLOW_OFFLINE_ACCESS: "1",
  };
  let server = await startServer(directory, config);
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const signUp = async (name: string) => {
    const response = await server.request("/api/auth/register", "POST", "", {
      email: name + "@example.test", password: "test-password",
    });
    assert.equal(response.status, 200);
    return (await response.json()).token;
  };
  const admin = await signUp("admin");
  const user = await signUp("user");
  const discovery = async () => (await server.request("/.well-known/oauth-authorization-server")).json();
  const overview = async () => (await server.request("/api/admin/overview", "GET", admin)).json();
  const policy = (mode: string, uris: string[], token = admin) =>
    server.request("/api/admin/oauth", "PUT", token, { mode, redirect_uris: uris });
  const register = (redirectUri: string, props = {}) => server.request("/register", "POST", "", {
    client_name: "Dynamic MCP Client", redirect_uris: [redirectUri], ...props,
  });

  assert.deepEqual((await overview()).oauth_registration, { mode: "disabled", redirect_uris: [approvedCallback] });
  assert.equal((await discovery()).registration_endpoint, undefined);
  assert.equal((await register(approvedCallback)).status, 401);
  assert.equal((await policy("public_https", [], user)).status, 403);
  assert.equal((await policy("public_https", ["https://example.test/callback#fragment"])).status, 400);
  assert.equal((await policy("unknown", [])).status, 400);

  const allowlist = await policy("allowlist", [approvedCallback, approvedCallback]);
  assert.deepEqual(await allowlist.json(), { mode: "allowlist", redirect_uris: [approvedCallback] });
  assert.equal((await discovery()).registration_endpoint, origin + "/register");
  assert.equal((await register(approvedCallback)).status, 201);
  assert.equal((await register(approvedCallback + "/other")).status, 400);
  assert.equal((await register(publicCallback)).status, 400);

  assert.equal((await policy("public_https", [])).status, 200);
  for (const invalid of [
    "http://client.example.test/callback", "https://localhost/callback",
    "https://10.1.2.3/callback", "https://user@client.example.test/callback",
    "https://client.example.test/callback#fragment",
  ]) {
    assert.equal((await register(invalid)).status, 400, invalid);
  }
  const registration = await register(publicCallback, {
    grant_types: ["authorization_code", "refresh_token"], scope: "mcp:resources offline_access",
  });
  assert.equal(registration.status, 201);
  const client = await registration.json();
  const verifier = "a".repeat(43);
  const authorization = {
    response_type: "code", redirect_uri: publicCallback, client_id: client.client_id,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", scope: client.scope, state: "client-state",
  };
  const exchange = {
    client_id: client.client_id, grant_type: "authorization_code", redirect_uri: publicCallback, code_verifier: verifier,
  };

  const landing = await server.request("/authorize?" + new URLSearchParams(authorization));
  assert.equal(landing.status, 302);
  assert.match(landing.headers.get("location") ?? "", /^\/#\/oauth\?/);
  assert.equal((await server.request("/mcp", "GET", client.client_id)).status, 401);
  assert.equal((await server.request("/token", "POST", "", { ...exchange, code: "missing" })).status, 400);
  assert.equal((await server.request("/api/oauth/approve", "POST", "", authorization)).status, 401);
  assert.equal((await server.request("/api/oauth/approve", "POST", user, {
    ...authorization, redirect_uri: publicCallback + "/other",
  })).status, 400);

  const denied = await server.request("/api/oauth/deny", "POST", user, authorization);
  const rejectedCallback = new URL((await denied.json()).redirect_to);
  assert.equal(rejectedCallback.searchParams.get("error"), "access_denied");
  assert.equal(rejectedCallback.searchParams.get("code"), null);

  const consent = await server.request("/api/oauth/approve", "POST", user, authorization);
  const redirect = new URL((await consent.json()).redirect_to);
  assert.equal(redirect.origin, new URL(publicCallback).origin);
  assert.equal(redirect.searchParams.get("state"), "client-state");
  const code = redirect.searchParams.get("code");
  assert.ok(code);
  assert.equal((await server.request("/token", "POST", "", {
    ...exchange, code, code_verifier: "b".repeat(43),
  })).status, 400);
  const exchangeResponse = await server.request("/token", "POST", "", new URLSearchParams({ ...exchange, code }).toString(), {
    "content-type": "application/x-www-form-urlencoded",
  });
  assert.equal(exchangeResponse.status, 200);
  const grant = await exchangeResponse.json();
  assert.ok(grant.refresh_token);

  assert.equal((await policy("disabled", [])).status, 200);
  assert.equal((await discovery()).registration_endpoint, undefined);
  assert.equal((await server.request("/api/oauth/approve", "POST", admin, authorization)).status, 400);
  assert.equal((await server.request("/mcp", "GET", grant.access_token)).status, 200);
  const rotated = await server.request("/token", "POST", "", {
    grant_type: "refresh_token", client_id: client.client_id, refresh_token: grant.refresh_token,
  });
  assert.equal(rotated.status, 200);
  const refreshed = await rotated.json();

  await server.stop();
  server = await startServer(directory, { ...config, CUTSO_OAUTH_REDIRECT_URIS: publicCallback });
  assert.deepEqual((await overview()).oauth_registration, { mode: "disabled", redirect_uris: [] });
  assert.equal((await server.request("/mcp", "GET", refreshed.access_token)).status, 200);
  const savedTokens = await (await server.request("/api/settings/mcp", "GET", user)).json();
  const currentToken = savedTokens.tokens.find((token: { label: string }) => token.label === "OAuth: Dynamic MCP Client");
  assert.ok(currentToken);
  assert.equal((await server.request("/api/settings/mcp/tokens/" + currentToken.id, "DELETE", user)).status, 200);
  assert.equal((await server.request("/mcp", "GET", refreshed.access_token)).status, 401);
});

test("automatic OAuth registration expires unused clients and limits registration attempts", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-oauth-limits-"));
  const callback = "https://client.example.test/callback";
  const registrationToken = "test-manual-registration-secret-with-entropy";
  const server = await startServer(directory, {
    CUTSO_OAUTH_REDIRECT_URIS: callback,
    CUTSO_OAUTH_REGISTRATION_TOKEN: registrationToken,
  });
  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  t.after(async () => {
    connection.close();
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const account = await server.request("/api/auth/register", "POST", "", {
    email: "admin@example.test", password: "test-password",
  });
  const { token } = await account.json();
  assert.equal((await server.request("/api/admin/oauth", "PUT", token, {
    mode: "allowlist", redirect_uris: [callback],
  })).status, 200);
  const register = (secret = "", uri = callback) => server.request("/register", "POST", secret, { redirect_uris: [uri] });
  const { client_id: pendingId } = await (await register()).json();
  const expiry = connection.prepare("SELECT registration_expires_at AS expiry FROM oauth_clients WHERE client_id = ?")
    .get(pendingId)?.expiry;
  assert.ok(Number(expiry) > Date.now() / 1000 + 86_390);
  connection.prepare("UPDATE oauth_clients SET registration_expires_at = 1 WHERE client_id = ?").run(pendingId);
  const expired = await server.request("/token", "POST", "", { client_id: pendingId, grant_type: "authorization_code" });
  assert.equal(expired.status, 401);
  assert.equal((await register()).status, 201);
  assert.equal(connection.prepare("SELECT client_id FROM oauth_clients WHERE client_id = ?").get(pendingId), undefined);
  for (let i = 2; i < 60; i++) {
    assert.equal((await register("", callback + "/other")).status, 400);
  }
  const limited = await register();
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.equal((await register(registrationToken)).status, 201);
});
