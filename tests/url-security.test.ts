import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("URL validation, IPv6/SSRF hardening, YouTube canonicalization, and thumbnail sanitization", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-sec-"));
  process.env.CUTSO_DATA = directory;
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const { assertSafeExternalUrl, assertSafeExternalUrlWithDns } = await import("../src/net.js");
  const { loadStore, db } = await import("../src/store.js");
  const { register } = await import("../src/auth.js");
  const services = await import("../src/services.js");
  const { getProvider } = await import("../src/providers.js");

  loadStore();
  const uid = register("sec@example.test", "test-password");

  // 1. Block unspecified IPv6, IPv4-mapped IPv6, loopback, metadata, non-http(s)
  for (const bad of [
    "http://[::]/",
    "http://[::1]/",
    "http://[0:0:0:0:0:0:0:0]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[0:0:0:0:0:ffff:7f00:1]/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://127.0.0.1/",
    "http://localhost:3000/",
    "file:///etc/passwd",
  ]) {
    assert.throws(() => assertSafeExternalUrl(bad), `expected block for ${bad}`);
  }

  // Allow public IPv4-mapped IPv6 and standard HTTPS
  assert.doesNotThrow(() => assertSafeExternalUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"));
  await assert.rejects(() => assertSafeExternalUrlWithDns("http://[::ffff:7f00:1]/"));

  // 2. YouTube canonicalization and domain matching
  assert.equal(
    services.normalizeExternalVideoUrl("https://youtu.be/dQw4w9WgXcQ?t=42"),
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
  );
  assert.equal(
    services.normalizeExternalVideoUrl("https://m.youtube.com/shorts/dQw4w9WgXcQ"),
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
  );
  assert.equal(
    services.normalizeExternalVideoUrl("https://youtube.com.attacker.example/watch?v=../../etc/passwd"),
    "https://youtube.com.attacker.example/watch?v=../../etc/passwd"
  );

  // 3. Webhook credential validation
  const webhook = getProvider("webhook");
  assert.ok(webhook);
  assert.throws(() => webhook.validateCredentials({ url: "http://127.0.0.1/hook" }));
  assert.throws(() => webhook.validateCredentials({ url: "http://[::ffff:7f00:1]/hook" }));
  assert.throws(() => webhook.validateCredentials({ url: "ftp://example.com/hook" }));
  assert.doesNotThrow(() => webhook.validateCredentials({ url: "https://example.com/hook" }));

  // 4. addVideoUrl thumbnail_url sanitization & YouTube canonicalization
  const addedBadThumb = services.addVideoUrl(
    "https://youtu.be/dQw4w9WgXcQ?si=abc",
    uid,
    { save_as_draft: true },
    { thumbnail_url: "http://127.0.0.1:8080/internal.png" }
  );
  const vBad = db.videos.get(addedBadThumb.video_id);
  assert.equal(vBad?.source_url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(vBad?.thumbnail_url, null);

  const addedGoodThumb = services.addVideoUrl(
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    uid,
    { save_as_draft: true },
    { thumbnail_url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" }
  );
  const vGood = db.videos.get(addedGoodThumb.video_id);
  assert.equal(vGood?.thumbnail_url, "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg");
});
