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
  const connection = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  t.after(() => connection.close());
  connection.prepare("INSERT INTO videos (id,user_id,has_real_media,options,status,created_at) VALUES ('v',?,0,'{}','ready',1)").run(admin.id);
  connection.exec(`INSERT INTO clips (id,video_id,title,description,hashtags,start,end,score,reason,created_at)
    VALUES ('c','v','Original','','',0,2,8,'',1)`);
  assert.deepEqual(await (await server.request("/api/videos", "GET", user.token)).json(), []);
  assert.equal((await server.request("/api/clips/c", "PATCH", user.token, { title: "Denied" })).status, 404);
  assert.equal((await server.request("/api/clips/c", "PATCH", admin.token, { title: "REST edit" })).status, 200);
  assert.equal(connection.prepare("SELECT title FROM clips").get()?.title, "REST edit");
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
});
