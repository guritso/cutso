import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getProvider, resolvePostChannels } from "../src/providers.js";
import type { Account } from "../src/models.js";

test("Postiz sends boolean brand disclosure settings for TikTok posts", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-postiz-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const videoPath = path.join(directory, "clip.mp4");
  fs.writeFileSync(videoPath, "test video");

  const baseUrl = "https://postiz.example.test/api/public/v1";
  const fetchMock = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === `${baseUrl}/upload`) {
      return Response.json({ id: "media-id", path: "/media/clip.mp4" });
    }
    assert.equal(url, `${baseUrl}/posts`);
    const { settings } = JSON.parse(String(init.body)).posts[0];
    assert.equal(settings.__type, "tiktok");
    assert.equal(settings.brand_content_toggle, false);
    assert.equal(settings.brand_organic_toggle, false);
    return Response.json([{ postId: "post-id" }]);
  });

  const provider = getProvider("postiz");
  assert.ok(provider);
  const result = await provider.publish(
    videoPath, "Clip title", "Clip description", { base_url: baseUrl, api_key: "test-key" },
    "", null, [{ id: "tiktok-id", identifier: "tiktok" }]
  );
  assert.equal(result.id, "post-id");
  assert.equal(fetchMock.mock.callCount(), 2);
});

const scheduleNChillApi = "https://schedulenchill.com/api";

test("Schedule & Chill accepts bare and wrapped account lists and rejects unexpected responses", async (t) => {
  const provider = getProvider("schedule-n-chill");
  assert.ok(provider?.syncChannels);
  const account = { id: 1, platform: "youtube", account_name: "Studio", is_active: true };
  const mockResponses: unknown[] = [
    [account],
    { accounts: [account], summary: { total: 1, ok: 1, needs_reconnect: 0 } },
    { data: { accounts: [account], count: 1 } },
    { accounts: [], count: 0, next_step: "Connect a channel" },
    { count: 0, next_step: "Connect a channel" },
    { message: "Unexpected response" },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json(mockResponses.shift()));

  const credentials = { api_key: "test-key" };
  for (let index = 0; index < 3; index++) {
    const [channel] = await provider.syncChannels(credentials);
    assert.equal(channel.id, "1");
    assert.equal(channel.name, "Studio");
  }
  assert.deepEqual(await provider.syncChannels(credentials), []);
  assert.deepEqual(await provider.syncChannels(credentials), []);
  await assert.rejects(provider.syncChannels(credentials), /invalid account list/);
});

test("Schedule & Chill syncs active accounts across pages and validates channel selection", async (t) => {
  const provider = getProvider("schedule-n-chill");
  assert.ok(provider?.syncChannels);
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer test-key");
    assert.equal(init.redirect, "error");
    if (url === `${scheduleNChillApi}/accounts?per_page=200&page=1`) {
      return Response.json({ data: [
        { id: 1, platform: "youtube", account_name: "Studio", is_active: true },
        { id: 2, platform: "tiktok", account_name: "Inactive", is_active: false },
      ], last_page: 2 });
    }
    assert.equal(url, `${scheduleNChillApi}/accounts?per_page=200&page=2`);
    return Response.json({ data: [{ id: 3, platform: "bluesky", username: "studio.test", is_active: true }], last_page: 2 });
  });
  const channels = await provider.syncChannels({ api_key: " test-key " });
  assert.deepEqual(channels.map(({ id, identifier, name }) => ({ id, identifier, name })), [
    { id: "1", identifier: "youtube", name: "Studio" },
    { id: "3", identifier: "bluesky", name: "studio.test" },
  ]);
  const account: Account = {
    id: "connection", provider: provider.id, user_id: 1, label: provider.name,
    network: "youtube, bluesky", credentials: "{}", channels, created_at: 1,
  };
  assert.deepEqual(resolvePostChannels(account, ["3"])?.channels?.map(({ id }) => id), ["3"]);
  assert.equal(resolvePostChannels(account, undefined)?.channels?.length, 2);
  assert.equal(resolvePostChannels(account, []), null);
  assert.equal(resolvePostChannels(account, ["1", "2"]), null);
  assert.equal(resolvePostChannels({ ...account, channels: [] }, undefined), null);
});

test("Schedule & Chill defaults TikTok posts to public, preserves saved privacy and reports partial delivery", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-schedule-n-chill-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const videoPath = path.join(directory, "clip.mp4");
  fs.writeFileSync(videoPath, "test video");

  let checks = 0;
  const publishedPrivacy: string[] = [];
  const fetchMock = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("Accept"), "application/json");
    if (url === `${scheduleNChillApi}/media`) {
      assert.equal(init.method, "POST");
      const file = (init.body as FormData).get("file") as File;
      assert.equal(file.name, "clip.mp4");
      assert.equal(file.type, "video/mp4");
      assert.equal(await file.text(), "test video");
      return Response.json({ id: 41 }, { status: 201 });
    }
    if (url === `${scheduleNChillApi}/posts`) {
      assert.equal(init.method, "POST");
      const privacy = publishedPrivacy.length ? "SELF_ONLY" : "PUBLIC_TO_EVERYONE";
      assert.deepEqual(JSON.parse(String(init.body)), {
        content: "Title\n\nCaption", account_ids: [1, 3], media_ids: [41], publish_now: true,
        platform_options: [{ account_id: 3, options: { privacy_level: privacy } }],
      });
      publishedPrivacy.push(privacy);
      return Response.json({ id: 55, status: "scheduled" }, { status: 201 });
    }
    assert.equal(url, `${scheduleNChillApi}/posts/55`);
    checks++;
    return Response.json({ id: 55, status: checks === 1 ? "scheduled" : "published", social_accounts: [
      { id: 1, pivot: { status: "published", platform_url: "https://example.test/video" } },
      { id: 3, pivot: checks === 1 ? { status: "publishing" } : { status: "failed", error_message: "Rejected" } },
    ] });
  });

  const provider = getProvider("schedule-n-chill");
  assert.ok(provider?.checkPublishStatus);
  const credentials = { api_key: "test-key" };
  const channels = [
    { id: "1", identifier: "youtube", name: "Studio" },
    { id: "3", identifier: "tiktok", name: "News" },
  ];
  const account: Account = {
    id: "connection", user_id: 1, label: provider.name, provider: provider.id,
    network: "", channels, credentials: JSON.stringify(credentials), created_at: 1,
  };
  assert.deepEqual(resolvePostChannels(account, undefined)?.channels, [
    channels[0], { ...channels[1], privacy_level: "PUBLIC_TO_EVERYONE" },
  ]);
  const accepted = await provider.publish(videoPath, "Title", "Caption", credentials, "", null, channels);
  assert.deepEqual(accepted, { id: "55", url: "", pending: true });
  assert.equal((await provider.checkPublishStatus(accepted.id, credentials, channels)).pending, true);
  assert.deepEqual(await provider.checkPublishStatus(accepted.id, credentials, channels), {
    id: "55", url: "https://example.test/video", failed: false, error: "News: Rejected",
  });
  const legacyPrivateChannels = [channels[0], { ...channels[1], privacy_level: "SELF_ONLY" }];
  await provider.publish(videoPath, "Title", "Caption", credentials, "", null, legacyPrivateChannels);
  assert.deepEqual(publishedPrivacy, ["PUBLIC_TO_EVERYONE", "SELF_ONLY"]);
  assert.equal(fetchMock.mock.callCount(), 6);
});

test("Schedule & Chill resumes a chunked video upload from the confirmed server offset", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-schedule-n-chill-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const videoPath = path.join(directory, "large.mp4");
  const size = 10_000_001;
  const chunkSize = 8_388_608;
  fs.writeFileSync(videoPath, Buffer.alloc(size));
  const uploadUrl = `${scheduleNChillApi}/media/uploads/session-id`;
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    seen.push(`${init.method || "GET"} ${url.slice(scheduleNChillApi.length)}`);
    if (url === `${scheduleNChillApi}/media/uploads`) {
      assert.deepEqual(JSON.parse(String(init.body)), {
        filename: "large.mp4", mime_type: "video/mp4", size_bytes: size,
      });
      return Response.json({ upload_id: "session-id", chunk_size: chunkSize });
    }
    if (url === `${uploadUrl}?offset=0`) {
      assert.equal((init.body as Blob).size, chunkSize);
      throw new TypeError("Lost response");
    }
    if (url === uploadUrl) return Response.json({ received_bytes: chunkSize });
    if (url === `${uploadUrl}?offset=${chunkSize}`) {
      assert.equal((init.body as Blob).size, size - chunkSize);
      return Response.json({ received_bytes: size });
    }
    if (url === `${uploadUrl}/complete`) return Response.json({ id: 56 });
    assert.equal(url, `${scheduleNChillApi}/posts`);
    assert.deepEqual(JSON.parse(String(init.body)).media_ids, [56]);
    return Response.json({ id: 57 }, { status: 201 });
  });

  const provider = getProvider("schedule-n-chill");
  assert.ok(provider);
  const result = await provider.publish(videoPath, "Title", "", { api_key: "test-key" }, "", null, [{ id: "1", identifier: "youtube" }]);
  assert.equal(result.id, "57");
  assert.deepEqual(seen, [
    "POST /media/uploads", "PATCH /media/uploads/session-id?offset=0", "GET /media/uploads/session-id",
    `PATCH /media/uploads/session-id?offset=${chunkSize}`, "POST /media/uploads/session-id/complete", "POST /posts",
  ]);
});

test("WebhookProvider rejects private URLs, disables redirects, and redacts webhook secret in errors", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-webhook-sec-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const videoPath = path.join(directory, "clip.mp4");
  fs.writeFileSync(videoPath, "test video");

  const provider = getProvider("webhook");
  assert.ok(provider);

  assert.throws(() => provider.validateCredentials({ url: "http://127.0.0.1:8080/hook" }), /private or local/);
  assert.throws(() => provider.validateCredentials({ url: "http://169.254.169.254/latest" }), /private or local/);

  await assert.rejects(
    provider.publish(videoPath, "T", "D", { url: "http://10.0.0.5/hook", secret: "whsec_test_123" }, "qualquer", null),
    /private or local/
  );

  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    return new Response("bad auth whsec_secret_leak_999", { status: 500 });
  });

  await assert.rejects(
    provider.publish(
      videoPath,
      "Title",
      "Desc",
      { url: "https://hooks.example.test/ingest", secret: "whsec_secret_leak_999" },
      "qualquer",
      null
    ),
    (err: Error) => {
      assert.match(err.message, /Webhook returned 500/);
      assert.equal(err.message.includes("whsec_secret_leak_999"), false);
      assert.ok(err.message.includes("[REDACTED]"));
      return true;
    }
  );
});

test("YouTubeProvider rejects unsafe or non-HTTPS upstream upload location URLs", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-yt-sec-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const videoPath = path.join(directory, "clip.mp4");
  fs.writeFileSync(videoPath, "test video");

  const provider = getProvider("youtube");
  assert.ok(provider);

  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "ya29.test_access_token" });
    }
    return new Response("", {
      status: 200,
      headers: { location: "http://127.0.0.1:9999/upload" },
    });
  });

  await assert.rejects(
    provider.publish(
      videoPath,
      "Title",
      "Desc",
      { client_id: "cid", client_secret: "csec", refresh_token: "rtok" },
      "youtube",
      null
    ),
    /private or local/
  );
});

