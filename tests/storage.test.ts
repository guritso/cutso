import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";

test("legacy migration, atomic writes, recovery and restart", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-storage-"));
  process.env.CUTSO_DATA = directory;
  const { db, loadStore, claimScheduledPost } = await import("../src/store.js");
  const { sql, transaction } = await import("../src/database.js");
  const { register } = await import("../src/auth.js");
  const services = await import("../src/services.js");
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const file = path.join(directory, "store.json");
  const databaseFile = path.join(directory, "cutso.sqlite");
  const user = { id: 7, email: "legacy@example.test", password_hash: "legacy-hash", created_at: 1 };
  const video = {
    id: "video", user_id: 7, source_url: null, title: "Original", author: null, duration: 8,
    resolution: null, thumbnail_url: null, thumbnail_path: null, path: null, has_real_media: false,
    options: {}, status: "ready", error: null, created_at: 1,
  };
  const clip = {
    id: "clip", video_id: video.id, title: "Original", description: "", hashtags: "",
    start: 0, end: 3, score: 8, reason: "", created_at: 1,
  };
  const render = {
    id: "render", clip_id: clip.id, path: null, options: "{}", status: "processing",
    error: null, size: null, duration: 3, created_at: 1,
  };
  const account = {
    id: "account", user_id: 7, provider: "webhook", network: null, label: "Example",
    credentials: "{}", created_at: 1,
  };
  const post = {
    id: "post", user_id: 7, render_id: render.id, account_id: account.id, provider: "webhook",
    network: "", title: "", description: "", scheduled_at: 1, status: "publishing",
    result: null, error: null, created_at: 1,
  };
  const future = Date.now() / 1000 + 86400;
  const snapshot = {
    users: [[7, user]], nextUserId: 42, videos: [[video.id, video]], clips: [[clip.id, clip]],
    renders: [[render.id, render]], accounts: [[account.id, account]], posts: [[post.id, post]],
    transcripts: [[video.id, { language: "en", duration: 8, source: "audio", segments: [{ text: "Bloco de áudio 1" }] }]],
    jobs: [["job", { id: "job", kind: "render", payload: '{"render_id":"render"}', user_id: 7,
      status: "queued", progress: 0, message: null, error: null, created_at: 1, updated_at: 1 }]],
    sessions: [["session", { user_id: 7, token_hash: "session", expires_at: future, created_at: 1 }]],
    revokedTokens: [["revoked", future], ["expired", 1]],
    mcpTokens: [["token", { id: "token", user_id: 7, prefix: "test", label: "Client", token_hash: "hash", last_used_at: null, created_at: 1 }]],
    mcpSessions: [["sid", { id: "sid", user_id: 7, token_id: "token", token_label: "Client", client_name: "Client", client_version: "1", user_agent: "", last_tool: null, connected_at: 1, last_seen: 1 }]],
    oauthClients: [["client", { client_id: "client", client_name: "Client", redirect_uris: [], token_endpoint_auth_method: "none", client_secret_hash: null, created_at: 1 }]],
    oauthRefreshTokens: [["refresh", { id: "refresh", token_hash: "refresh-hash", user_id: 7, client_id: "client", client_name: "Client", mcp_token_id: "token", scope: "mcp:tools", created_at: 1, expires_at: future }]],
    userCookies: [[7, { user_id: 7, cookie_count: 1, domains: ["example.test"], updated_at: 1 }]],
    userAiConfigs: [[7, { user_id: 7, provider: "custom", api_key: "test-key", model: "test", updated_at: 1 }]],
    siteSettings: { allow_registration: true },
  };

  fs.writeFileSync(file, JSON.stringify({ ...snapshot, clips: [[clip.id, clip], [clip.id, clip]] }));
  assert.throws(loadStore, /legacy collection: clips/);
  assert.equal(fs.existsSync(databaseFile), false);
  const original = JSON.stringify(snapshot);
  fs.writeFileSync(file, original);
  loadStore();
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(db.users.get(7)?.role, "admin");
  assert.equal(register("new@example.test", "example-password"), 42);
  assert.equal(db.users.get(42)?.role, "user");
  assert.throws(() => db.users.delete(7), /administrator/);
  assert.throws(() => sql().exec("UPDATE users SET role = 'user' WHERE id = 7"), /administrator/);
  assert.equal(db.sessions.get("session")?.expires_at, future);
  assert.equal(db.revokedTokens.get("expired"), undefined);
  assert.equal(db.revokedTokens.get("revoked"), future);
  assert.equal(db.transcripts.get(video.id)?.source, "none");
  assert.equal(db.oauthRefreshTokens.get("refresh")?.mcp_token_id, "token");
  assert.equal(db.mcpSessions.get("sid")?.token_id, "token");
  assert.equal(db.userAiConfigs.get(7)?.api_key, "test-key");
  assert.deepEqual(db.userCookies.get(7)?.domains, ["example.test"]);
  assert.equal(db.posts.get("post")?.status, "failed");
  assert.equal(claimScheduledPost("post"), false);
  const acceptedPost = {
    ...post, id: "accepted-post", provider: "schedule-n-chill", result: '{"id":"55","url":"","pending":true}',
  };
  db.posts.set(acceptedPost.id, acceptedPost);

  const worker = db.videos.get(video.id)!;
  const editor = db.videos.get(video.id)!;
  editor.title = "Edited while processing";
  db.videos.update(editor);
  worker.status = "draft";
  db.videos.update(worker);
  assert.equal(db.videos.get(video.id)?.title, editor.title);

  const untouched = sql().prepare("SELECT total_changes() AS count");
  const before = Number(untouched.get()!.count);
  services.updateClip(db.clips.get(clip.id)!, { title: "Saved" });
  assert.equal(Number(untouched.get()!.count) - before, 1);
  sql().exec("CREATE TEMP TRIGGER reject_clip BEFORE INSERT ON clips BEGIN SELECT RAISE(ABORT, 'test write failure'); END");
  assert.throws(() => services.saveManualClips(video.id, [{ title: "Replacement", start: 0, end: 4 }]), /test write failure/);
  assert.equal(db.clips.get(clip.id)?.title, "Saved");
  sql().exec("DROP TRIGGER reject_clip");
  const { revokeMcpToken } = await import("../src/mcp.js");
  assert.throws(() => transaction(() => {
    revokeMcpToken(7, "token");
    throw new Error("cancel");
  }), /cancel/);
  assert.ok(db.mcpTokens.has("token") && db.oauthRefreshTokens.has("refresh") && db.mcpSessions.has("sid"));

  // Use a local source to exercise both recovery workers without external downloads.
  const media = path.join(directory, "source.mp4");
  execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=10", "-t", "3", "-c:v", "libx264", "-threads", "1", media]);
  const pending = db.videos.get(video.id)!;
  Object.assign(pending, { path: media, has_real_media: true, status: "selecting", resume_stage: "selecting",
    pending_action: "analyze_file", options: { save_as_draft: true } });
  db.videos.update(pending);
  const resumed = await services.resumeInterruptedJobsOnBoot();
  assert.deepEqual(resumed, { resumed_videos: 1, resumed_renders: 1 });
  const deadline = Date.now() + 30000;
  while ((db.videos.get(video.id)?.status !== "draft" || db.renders.get(render.id)?.status !== "completed") && Date.now() < deadline) {
    await delay(100);
    assert.notEqual(db.renders.get(render.id)?.status, "failed", db.renders.get(render.id)?.error ?? "");
  }
  assert.equal(db.renders.get(render.id)?.status, "completed");
  assert.equal(db.videos.get(video.id)?.status, "draft");

  for (let i = 0; i < 2; i++) {
    sql().close();
    loadStore();
    assert.equal(db.users.size, 2);
    assert.equal(db.clips.get(clip.id)?.title, "Saved");
    assert.equal(db.renders.get(render.id)?.status, "completed");
    assert.equal(db.posts.get("post")?.status, "failed");
    assert.equal(db.posts.get(acceptedPost.id)?.status, "publishing");
    assert.equal(db.posts.get(acceptedPost.id)?.result, acceptedPost.result);
  }
  transaction(() => {
    for (let i = 0; i < 201; i++) {
      db.jobs.set("pending-" + i, {
        id: "pending-" + i, user_id: 7, kind: "analyze", payload: "{}", status: "queued",
        progress: 0, message: null, error: null, created_at: i, updated_at: i,
      });
    }
  });
  sql().close();
  loadStore();
  assert.equal(db.jobs.size, 201);
  assert.ok(db.jobs.values().every((job) => job.status === "queued"));
  sql().close();
  fs.truncateSync(databaseFile, 0);
  assert.throws(loadStore, /schema/);
});
