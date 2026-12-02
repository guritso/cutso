import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

async function startServer(directory: string, extraEnv: Record<string, string> = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.CUTSO_YOUTUBE_CLIENT_ID;
  delete cleanEnv.CUTSO_YOUTUBE_CLIENT_SECRET;
  delete cleanEnv.CUTSO_TIKTOK_CLIENT_KEY;
  delete cleanEnv.CUTSO_TIKTOK_CLIENT_SECRET;
  delete cleanEnv.CUTSO_META_APP_ID;
  delete cleanEnv.CUTSO_META_APP_SECRET;
  delete cleanEnv.CUTSO_FACEBOOK_APP_ID;
  delete cleanEnv.CUTSO_FACEBOOK_APP_SECRET;
  delete cleanEnv.CUTSO_INSTAGRAM_APP_ID;
  delete cleanEnv.CUTSO_INSTAGRAM_APP_SECRET;

  const child = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
    env: {
      ...cleanEnv,
      CUTSO_DATA: directory,
      CUTSO_ALLOW_REGISTRATION: "1",
      CUTSO_SECRET_KEY: "social-oauth-test-secret-key",
      PORT: "0",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let diagnostic = "";
  child.stderr.on("data", (chunk) => {
    diagnostic += chunk;
  });
  const lines = createInterface({ input: child.stdout });
  child.once("exit", () => lines.close());
  for await (const line of lines) {
    const port = line.match(/Cutso listening on http:\/\/0\.0\.0\.0:(\d+)/)?.[1];
    if (port) {
      return {
        port,
        async request(route: string, method = "GET", token = "", body?: object) {
          return fetch(`http://127.0.0.1:${port}${route}`, {
            method,
            headers: {
              ...(token ? { authorization: "Bearer " + token } : {}),
              ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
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

test("developer-owned social OAuth apps gate Accounts Connect state, admin management, and encryption at rest", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-social-oauth-http-"));
  const server = await startServer(directory);
  t.after(async () => {
    await server.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const adminRes = await server.request("/api/auth/register", "POST", "", {
    email: "admin-oauth@example.test",
    password: "strong-password-123",
  });
  assert.equal(adminRes.status, 200);
  const { token: adminToken } = await adminRes.json();

  const userRes = await server.request("/api/auth/register", "POST", "", {
    email: "user-oauth@example.test",
    password: "strong-password-123",
  });
  assert.equal(userRes.status, 200);
  const { token: userToken } = await userRes.json();

  // Internal social providers expose no app setup fields/notes to users and default to unconfigured.
  const initialProviders = await (await server.request("/api/providers", "GET", userToken)).json();
  for (const id of ["youtube", "tiktok", "instagram", "facebook"]) {
    const prov = initialProviders.find((item: { id: string }) => item.id === id);
    assert.ok(prov);
    assert.equal(prov.kind, "internal");
    assert.equal(prov.oauth, true);
    assert.equal(prov.oauth_configured, false);
    assert.deepEqual(prov.fields, []);
    assert.equal(prov.notes, "");
  }
  const postiz = initialProviders.find((item: { id: string }) => item.id === "postiz");
  assert.ok(postiz && postiz.oauth === false && postiz.fields.length > 0);

  // Manual POST /api/accounts is blocked for internal OAuth providers.
  const manualRes = await server.request("/api/accounts", "POST", userToken, {
    provider: "youtube",
    label: "Manual YT",
    credentials: { client_id: "x", client_secret: "y", refresh_token: "z" },
  });
  assert.equal(manualRes.status, 400);
  assert.equal((await manualRes.json()).code, "social_oauth_required");

  // Starting OAuth fails cleanly while dev app is unconfigured.
  const unconfiguredStart = await server.request("/api/accounts/oauth/youtube/start", "POST", userToken);
  assert.equal(unconfiguredStart.status, 400);
  assert.equal((await unconfiguredStart.json()).code, "social_app_not_configured");

  // Non-admin users cannot manage dev OAuth app credentials.
  const forbiddenPut = await server.request("/api/admin/social-apps/youtube", "PUT", userToken, {
    client_id: "yt-client-id",
    client_secret: "yt-client-secret",
  });
  assert.equal(forbiddenPut.status, 403);

  // Admin saves YouTube OAuth app credentials and gets masked overview + callback URL.
  const secretValue = "yt-super-secret-value-9876";
  const saveRes = await server.request("/api/admin/social-apps/youtube", "PUT", adminToken, {
    client_id: "yt-dev-client-id.apps.googleusercontent.com",
    client_secret: secretValue,
  });
  assert.equal(saveRes.status, 200);
  const savedApp = await saveRes.json();
  assert.equal(savedApp.provider, "youtube");
  assert.equal(savedApp.configured, true);
  assert.equal(savedApp.source, "panel");
  assert.equal(savedApp.client_id, "yt-dev-client-id.apps.googleusercontent.com");
  assert.ok(!savedApp.client_secret_hint.includes(secretValue));
  assert.match(savedApp.callback_url, /\/api\/accounts\/oauth\/youtube\/callback$/);

  // Verify the raw client secret is encrypted at rest in SQLite.
  const sqlite = new DatabaseSync(path.join(directory, "cutso.sqlite"));
  const row = sqlite.prepare("SELECT social_oauth_apps FROM site_settings WHERE id = 1").get() as {
    social_oauth_apps?: string;
  };
  sqlite.close();
  assert.ok(row.social_oauth_apps);
  assert.equal(row.social_oauth_apps.includes(secretValue), false);

  // Regular user now sees oauth_configured: true without seeing any client_id/secret.
  const configuredProvidersRes = await server.request("/api/providers", "GET", userToken);
  const configuredText = await configuredProvidersRes.text();
  assert.equal(configuredText.includes("yt-dev-client-id"), false);
  assert.equal(configuredText.includes(secretValue), false);
  const configuredProviders = JSON.parse(configuredText);
  assert.equal(configuredProviders.find((p: { id: string }) => p.id === "youtube").oauth_configured, true);
  assert.equal(configuredProviders.find((p: { id: string }) => p.id === "tiktok").oauth_configured, false);

  // Regular user can start YouTube OAuth and receives Google's authorization URL.
  const startRes = await server.request("/api/accounts/oauth/youtube/start", "POST", userToken);
  assert.equal(startRes.status, 200);
  const startBody = await startRes.json();
  const authUrl = new URL(startBody.url);
  assert.equal(authUrl.origin, "https://accounts.google.com");
  assert.equal(authUrl.searchParams.get("client_id"), "yt-dev-client-id.apps.googleusercontent.com");
  assert.equal(authUrl.searchParams.get("redirect_uri"), startBody.callback_url);
  assert.ok(authUrl.searchParams.get("state"));

  // Admin overview exposes social_apps with callback URLs.
  const overview = await (await server.request("/api/admin/overview", "GET", adminToken)).json();
  assert.equal(overview.social_apps.length, 4);
  assert.equal(overview.social_apps.find((s: { provider: string }) => s.provider === "youtube").configured, true);

  // Admin can remove the panel configuration and revert YouTube to unconfigured.
  const delRes = await server.request("/api/admin/social-apps/youtube", "DELETE", adminToken);
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).configured, false);
  const afterDelProviders = await (await server.request("/api/providers", "GET", userToken)).json();
  assert.equal(afterDelProviders.find((p: { id: string }) => p.id === "youtube").oauth_configured, false);
});

test("OAuth callback persists user token and YouTubeProvider publishes using server dev credentials", async (t) => {
  const unitDir = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-social-oauth-unit-"));
  t.after(() => fs.rmSync(unitDir, { recursive: true, force: true }));

  process.env.CUTSO_DATA = unitDir;
  process.env.CUTSO_SECRET_KEY = "unit-social-oauth-secret";

  const { loadStore, db, now } = await import("../src/store.js");
  const {
    saveAdminSocialAppConfig,
    startSocialOAuth,
    completeSocialOAuthCallback,
    renderSocialOAuthCallbackHtml,
  } = await import("../src/socialOAuth.js");
  const { parseAccountCredentials } = await import("../src/secrets.js");
  const { getProvider } = await import("../src/providers.js");

  loadStore();
  db.users.set(1, {
    id: 1,
    email: "creator@example.test",
    password_hash: "x",
    role: "admin",
    created_at: now(),
  });

  saveAdminSocialAppConfig(
    "youtube",
    { client_id: "server-yt-cid", client_secret: "server-yt-csec-1234" },
    "https://cutso.example.test"
  );

  const { url } = startSocialOAuth(1, "youtube", "https://cutso.example.test");
  const state = new URL(url).searchParams.get("state")!;
  assert.ok(state);

  t.mock.method(globalThis, "fetch", async (target: string | URL, init?: RequestInit) => {
    const urlStr = String(target);
    if (urlStr === "https://oauth2.googleapis.com/token") {
      const bodyStr = String(init?.body || "");
      const params = new URLSearchParams(bodyStr);
      assert.equal(params.get("client_id"), "server-yt-cid");
      assert.equal(params.get("client_secret"), "server-yt-csec-1234");
      if (params.get("grant_type") === "authorization_code") {
        assert.equal(params.get("code"), "auth-code-123");
        return Response.json({
          access_token: "ya29.first-token",
          refresh_token: "1//yt-refresh-token",
        });
      }
      assert.equal(params.get("grant_type"), "refresh_token");
      assert.equal(params.get("refresh_token"), "1//yt-refresh-token");
      return Response.json({ access_token: "ya29.publish-token" });
    }
    if (urlStr.startsWith("https://www.googleapis.com/youtube/v3/channels")) {
      return Response.json({
        items: [{ id: "UC_CHAN_1", snippet: { title: "Creator Studio" } }],
      });
    }
    if (urlStr.startsWith("https://www.googleapis.com/upload/youtube/v3/videos")) {
      return new Response("", {
        status: 200,
        headers: { location: "https://upload.example.test/youtube-session" },
      });
    }
    if (urlStr === "https://upload.example.test/youtube-session") {
      return Response.json({ id: "yt_video_999" });
    }
    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  });

  const completed = await completeSocialOAuthCallback("youtube", {
    code: "auth-code-123",
    state,
  });
  assert.equal(completed.provider, "youtube");
  assert.equal(completed.label, "Creator Studio");

  const account = db.accounts.get(completed.accountId);
  assert.ok(account);
  const storedCreds = parseAccountCredentials(account.credentials);
  assert.equal(storedCreds.refresh_token, "1//yt-refresh-token");
  assert.equal(storedCreds.client_id, undefined);
  assert.equal(storedCreds.client_secret, undefined);

  const videoFile = path.join(unitDir, "clip.mp4");
  fs.writeFileSync(videoFile, "mp4-bytes");
  const ytProvider = getProvider("youtube")!;
  const published = await ytProvider.publish(
    videoFile,
    "Short Title",
    "Short Description",
    storedCreds,
    "youtube",
    null
  );
  assert.equal(published.id, "yt_video_999");
  assert.equal(published.url, "https://www.youtube.com/shorts/yt_video_999");

  // Callback page uses external scripts only (CSP script-src 'self') and escapes markup.
  const html = renderSocialOAuthCallbackHtml({
    ok: false,
    provider: "youtube",
    error: '<script>alert("xss")</script>',
  });
  assert.match(html, /<script src="\/social-oauth-callback\.js"><\/script>/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert/);
});
