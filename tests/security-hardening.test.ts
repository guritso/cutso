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

function readSqliteArtifactsText(directory: string): string {
  return ["cutso.sqlite", "cutso.sqlite-wal"]
    .map((name) => path.join(directory, name))
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file).toString("utf8"))
    .join("\n");
}

test("encrypts stored credentials, AI keys, and cookies at rest and enforces restrictive permissions", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-secrets-at-rest-"));
  const secretKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const server = await startServer(directory, { CUTSO_SECRET_KEY: secretKey });
  let stopped = false;
  t.after(async () => {
    if (!stopped) await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const reg = await server.request("/api/auth/register", "POST", "", {
    email: "admin@example.test",
    password: "strong-password-123",
  });
  assert.equal(reg.status, 200);
  const { token } = await reg.json();

  // Save a webhook account with secret, user AI key, server default AI key, user cookies, and server cookies
  const webhookSecret = "whsec_super_secret_token_987654";
  const accRes = await server.request("/api/accounts", "POST", token, {
    provider: "webhook",
    network: "qualquer",
    label: "Secure Hook",
    credentials: { url: "https://hooks.example.test/cutso", secret: webhookSecret },
  });
  assert.equal(accRes.status, 200);

  const userAiKey = "sk-user-secret-key-99887766";
  const userAiRes = await server.request("/api/settings/ai", "PUT", token, {
    provider: "openai",
    api_key: userAiKey,
    model: "gpt-4o-mini",
  });
  assert.equal(userAiRes.status, 200);

  const serverAiKey = "sk-admin-server-key-55443322";
  const adminAiRes = await server.request("/api/admin/ai", "PUT", token, {
    provider: "gemini",
    api_key: serverAiKey,
    model: "gemini-2.5-flash",
  });
  assert.equal(adminAiRes.status, 200);

  const netscapeHeader = "# Netscape HTTP Cookie File\n";
  const userCookieVal = "user_session_secret_cookie_abc";
  const serverCookieVal = "server_session_secret_cookie_xyz";
  const userCookieRes = await server.request("/api/settings/cookies", "PUT", token, {
    cookies: `${netscapeHeader}.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\t${userCookieVal}\n`,
  });
  assert.equal(userCookieRes.status, 200);

  const adminCookieRes = await server.request("/api/admin/cookies", "PUT", token, {
    cookies: `${netscapeHeader}.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSAPISID\t${serverCookieVal}\n`,
  });
  assert.equal(adminCookieRes.status, 200);

  // Stop server so SQLite WAL checkpoints into cutso.sqlite cleanly
  await server.stop();
  stopped = true;

  const sqliteText = readSqliteArtifactsText(directory);
  assert.ok(sqliteText.includes("enc:v1:"), "expected encrypted payload marker in SQLite");
  assert.equal(sqliteText.includes(webhookSecret), false);
  assert.equal(sqliteText.includes(userAiKey), false);
  assert.equal(sqliteText.includes(serverAiKey), false);

  const userCookiesOnDisk = fs.readFileSync(path.join(directory, "cookies_u1.txt"), "utf8");
  const serverCookiesOnDisk = fs.readFileSync(path.join(directory, "cookies_server.txt"), "utf8");
  assert.ok(userCookiesOnDisk.startsWith("enc:v1:"));
  assert.ok(serverCookiesOnDisk.startsWith("enc:v1:"));
  assert.equal(userCookiesOnDisk.includes(userCookieVal), false);
  assert.equal(serverCookiesOnDisk.includes(serverCookieVal), false);

  if (process.platform !== "win32") {
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(directory, "cutso.sqlite")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(directory, "cookies_u1.txt")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(directory, "cookies_server.txt")).mode & 0o777, 0o600);
  }

  // Restart with same key: encrypted AI config and cookies must still be readable
  const restarted = await startServer(directory, { CUTSO_SECRET_KEY: secretKey });
  stopped = false;
  t.after(async () => {
    if (!stopped) await restarted.stop();
  });

  const aiInfo = await (await restarted.request("/api/settings/ai", "GET", token)).json();
  assert.equal(aiInfo.configured, true);
  assert.equal(aiInfo.source, "web");
  assert.equal(aiInfo.api_key_hint, "sk-u••••7766");

  const entries = await (await restarted.request("/api/settings/cookies/entries", "GET", token)).json();
  assert.equal(entries.entries.length, 1);
  assert.equal(entries.entries[0].name, "cookies.txt");

  const cookiesInfo = await (await restarted.request("/api/settings/cookies", "GET", token)).json();
  assert.ok(Array.isArray(cookiesInfo.domains) && cookiesInfo.domains.includes("youtube.com"));
  assert.ok(Array.isArray(cookiesInfo.personal_platforms) && cookiesInfo.personal_platforms.includes("youtube"));
  assert.equal(cookiesInfo.youtube_configured, true);

  await restarted.stop();
  stopped = true;
});

test("migrates legacy plaintext credentials and cookies on startup when CUTSO_SECRET_KEY is introduced", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-secrets-migrate-"));
  const cleanEnv = { ...process.env };
  delete cleanEnv.CUTSO_SECRET_KEY;
  delete cleanEnv.CUTSO_ENCRYPTION_KEY;

  // Boot once without CUTSO_SECRET_KEY (legacy state)
  const legacy = await startServer(directory, { CUTSO_SECRET_KEY: "", CUTSO_ENCRYPTION_KEY: "" });
  let stopped = false;
  t.after(async () => {
    if (!stopped) await legacy.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const reg = await legacy.request("/api/auth/register", "POST", "", {
    email: "legacy@example.test",
    password: "strong-password-123",
  });
  const { token } = await reg.json();
  const legacySecret = "legacy_plain_webhook_secret_123";
  assert.equal((await legacy.request("/api/accounts", "POST", token, {
    provider: "webhook",
    network: "qualquer",
    label: "Legacy Hook",
    credentials: { url: "https://hooks.example.test/legacy", secret: legacySecret },
  })).status, 200);

  const legacyCookieVal = "legacy_plain_cookie_999";
  assert.equal((await legacy.request("/api/settings/cookies", "PUT", token, {
    cookies: `# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\t${legacyCookieVal}\n`,
  })).status, 200);

  await legacy.stop();
  stopped = true;

  assert.ok(readSqliteArtifactsText(directory).includes(legacySecret));
  assert.ok(fs.readFileSync(path.join(directory, "cookies_u1.txt"), "utf8").includes(legacyCookieVal));

  // Restart with CUTSO_SECRET_KEY configured: auto-migration should encrypt both DB and files
  const hardened = await startServer(directory, {
    CUTSO_SECRET_KEY: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
  });
  stopped = false;
  await hardened.stop();
  stopped = true;

  const migratedSqlite = readSqliteArtifactsText(directory);
  assert.ok(migratedSqlite.includes("enc:v1:"));
  assert.equal(migratedSqlite.includes(legacySecret), false);
  const migratedCookies = fs.readFileSync(path.join(directory, "cookies_u1.txt"), "utf8");
  assert.ok(migratedCookies.startsWith("enc:v1:"));
  assert.equal(migratedCookies.includes(legacyCookieVal), false);
});

test("blocks internal webhook URLs, restricts query tokens to GET/HEAD, and sets no-store on OAuth endpoints", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-endpoint-hardening-"));
  const server = await startServer(directory, { CUTSO_SECRET_KEY: "test-persistent-secret-key-for-endpoints" });
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const reg = await server.request("/api/auth/register", "POST", "", {
    email: "owner@example.test",
    password: "strong-password-123",
  });
  const { token } = await reg.json();

  // Webhook URL must block loopback, link-local metadata, and private RFC1918 targets
  for (const blockedUrl of [
    "http://127.0.0.1:4416/hook",
    "http://169.254.169.254/latest/meta-data",
    "http://10.0.0.1/internal",
  ]) {
    const res = await server.request("/api/accounts", "POST", token, {
      provider: "webhook",
      network: "qualquer",
      label: "Bad Hook",
      credentials: { url: blockedUrl, secret: "abc" },
    });
    assert.equal(res.status, 400);
  }

  // Query-string ?token= works for GET but is rejected on POST/DELETE mutations
  const queryGet = await server.request(`/api/accounts?token=${encodeURIComponent(token)}`, "GET");
  assert.equal(queryGet.status, 200);

  const queryPost = await server.request(`/api/accounts?token=${encodeURIComponent(token)}`, "POST", "", {
    provider: "webhook",
    network: "qualquer",
    label: "Query Token Hook",
    credentials: { url: "https://hooks.example.test/ok", secret: "abc" },
  });
  assert.equal(queryPost.status, 401);

  // Invalid OAuth /authorize returns no-store
  const authz = await server.request("/authorize?response_type=code&client_id=missing", "GET");
  assert.equal(authz.status, 400);
  assert.ok((authz.headers.get("cache-control") || "").includes("no-store"));

  const denyRes = await server.request("/api/oauth/deny", "POST", token, {});
  assert.equal(denyRes.status, 400);
  assert.ok((denyRes.headers.get("cache-control") || "").includes("no-store"));
});

