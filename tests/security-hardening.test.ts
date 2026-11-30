import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

async function startServer(directory: string, env: NodeJS.ProcessEnv = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.CUTSO_ALLOW_REGISTRATION;
  delete cleanEnv.CUTSO_MAX_UPLOAD_SIZE;
  delete cleanEnv.CUTSO_TRUST_PROXY;
  const child = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
    env: { ...cleanEnv, CUTSO_DATA: directory, PORT: "0", ...env },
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
        port,
        async request(route: string, method = "GET", token = "", body?: object | string | FormData, headers?: Record<string, string>) {
          const isForm = typeof FormData !== "undefined" && body instanceof FormData;
          return fetch(`http://127.0.0.1:${port}${route}`, {
            method,
            redirect: "manual",
            headers: {
              ...(token ? { authorization: "Bearer " + token } : {}),
              ...(!isForm && body !== undefined ? { "content-type": "application/json" } : {}),
              ...headers,
            },
            body: isForm ? body : typeof body === "string" ? body : body ? JSON.stringify(body) : undefined,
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

test("registration auto-closes after first admin bootstrap unless CUTSO_ALLOW_REGISTRATION=1", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-bootstrap-close-"));
  const server = await startServer(directory);
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const before = await (await server.request("/api/config")).json();
  assert.equal(before.registration_open, true);

  const first = await server.request("/api/auth/register", "POST", "", {
    email: "first-admin@example.test",
    password: "strong-password-123",
  });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.role, "admin");

  const after = await (await server.request("/api/config")).json();
  assert.equal(after.registration_open, false);

  const second = await server.request("/api/auth/register", "POST", "", {
    email: "intruder@example.test",
    password: "strong-password-123",
  });
  assert.equal(second.status, 403);

  // Admin can still intentionally re-open registration if desired.
  const reopen = await server.request("/api/admin/registration", "POST", firstBody.token, { enabled: true });
  assert.equal(reopen.status, 200);
  const third = await server.request("/api/auth/register", "POST", "", {
    email: "invited@example.test",
    password: "strong-password-123",
  });
  assert.equal(third.status, 200);
  assert.equal((await third.json()).role, "user");
});

test("upload limits reject oversized and empty files and clean up temporary uploads", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-upload-limits-"));
  const server = await startServer(directory, { CUTSO_MAX_UPLOAD_SIZE: "1024" });
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const reg = await server.request("/api/auth/register", "POST", "", {
    email: "uploader@example.test",
    password: "strong-password-123",
  });
  const { token } = await reg.json();

  const oversizedForm = new FormData();
  oversizedForm.append("file", new Blob([Buffer.alloc(2048, 65)]), "too-big.mp4");
  const oversized = await server.request("/api/videos/upload", "POST", token, oversizedForm);
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).code, "limit_file_size");

  const emptyForm = new FormData();
  emptyForm.append("file", new Blob([]), "empty.mp4");
  const empty = await server.request("/api/videos/upload", "POST", token, emptyForm);
  assert.equal(empty.status, 400);

  const uploadsLeft = fs.readdirSync(path.join(directory, "uploads"));
  assert.deepEqual(uploadsLeft, []);
});

test("auth validates password bounds and rate limits repeated login failures", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-auth-hardening-"));
  const server = await startServer(directory);
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const tooLong = await server.request("/api/auth/register", "POST", "", {
    email: "user@example.test",
    password: "a".repeat(257),
  });
  assert.equal(tooLong.status, 400);

  const created = await server.request("/api/auth/register", "POST", "", {
    email: "user@example.test",
    password: "valid-password-123",
  });
  assert.equal(created.status, 200);

  for (let i = 0; i < 10; i++) {
    const attempt = await server.request("/api/auth/login", "POST", "", {
      email: "user@example.test",
      password: "wrong-password",
    });
    assert.equal(attempt.status, 401);
  }

  const throttled = await server.request("/api/auth/login", "POST", "", {
    email: "user@example.test",
    password: "valid-password-123",
  });
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get("retry-after")) > 0);
  assert.equal((await throttled.json()).code, "rate_limited");
});
