import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getProvider } from "../src/providers.js";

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
