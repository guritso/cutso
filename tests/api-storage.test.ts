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
  assert.equal((await server.request("/api/admin/overview", "GET", admin.token)).status, 200);
  const framingPath = "/api/admin/smart-framing";
  assert.equal((await server.request(framingPath, "PUT", user.token, { engine: "pyautoflip" })).status, 403);
  assert.equal((await server.request(framingPath, "PUT", admin.token, { engine: "unknown" })).status, 400);
  for (const engine of ["autocrop-vertical", "pyautoflip"]) {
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
  connection.prepare("UPDATE videos SET source_url = ?, path = ?, has_real_media = 1, youtube_id = 'cachetest01' WHERE id = 'v'")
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
      ALTER TABLE videos DROP COLUMN shareable_source;
      DROP INDEX videos_youtube_id;
      ALTER TABLE videos DROP COLUMN youtube_id;
      ALTER TABLE transcripts DROP COLUMN shareable;
      PRAGMA user_version = 4;
    `);
  } finally {
    connection.close();
  }

  server = await startServer(directory);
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
