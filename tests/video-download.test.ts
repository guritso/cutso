import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";

test("URL download jobs preserve the cause of yt-dlp failures", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-download-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  fs.mkdirSync(bin);
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://pot.example.test/ping") return new Response("ok");
    return new Response(null, { headers: { "content-type": "text/html" } });
  });
  process.env.CUTSO_DATA = directory;
  process.env.CUTSO_MAINTENANCE = "0";
  process.env.CUTSO_POT_PROVIDER_URL = "https://pot.example.test";
  process.env.PATH = bin + path.delimiter + process.env.PATH;
  delete process.env.CUTSO_DOWNLOAD_TIMEOUT;

  fs.writeFileSync(path.join(bin, "yt-dlp"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const url = args.at(-1);
if (args.includes("--version")) {
  console.log("test-version");
} else if (args.includes("--dump-single-json")) {
  console.log(JSON.stringify({ title: "Test VOD", duration: 8940, formats: [{}] }));
} else if (url.includes("twitch.tv")) {
  fs.writeFileSync(args[args.indexOf("-o") + 1] + ".part", "partial");
  console.error('[debug] Invoking hlsnative downloader');
  setTimeout(() => process.exit(1), 4000);
} else if (url.includes("kick.com")) {
  console.log("[download] File is larger than max-filesize (2000 bytes > 1000 bytes). Aborting.");
} else {
  console.error("[debug] Command-line config: --max-filesize 1500M");
  console.error("ERROR: unable to download video data: HTTP Error 404: Not Found");
  console.error("[debug] Invoking hlsnative downloader");
  process.exitCode = 1;
}
`, { mode: 0o755 });

  const { addVideoUrl, cancelQueueItem, getAdminQueue } = await import("../src/services.js");
  const { register } = await import("../src/auth.js");
  const { db, loadStore } = await import("../src/store.js");
  const { VIDEOS_DIR } = await import("../src/config.js");
  loadStore();
  const userId = register("download@example.test", "test-password");

  async function download(url: string) {
    const { job_id, video_id } = addVideoUrl(url, userId);
    for (let i = 0; i < 250; i++) {
      const job = db.jobs.get(job_id);
      if (job?.status === "failed") return { job, videoId: video_id };
      await delay(25);
    }
    assert.fail("Download job did not report failure");
  }

  const kick = await download("https://kick.com/video/test");
  assert.match(kick.job.error ?? "", /maximum download file size/);
  assert.match(kick.job.error_detail ?? "", /\[download\] File is larger than max-filesize/);
  assert.ok(kick.job.logs?.some((entry) => /timeout=3600s, pot=no/.test(entry.text)));

  const youtube = await download("https://www.youtube.com/watch?v=abcdefghijk");
  assert.match(youtube.job.error ?? "", /HTTP 404/);
  assert.equal(youtube.job.error_detail, "ERROR: unable to download video data: HTTP Error 404: Not Found");
  assert.ok(youtube.job.logs?.some((entry) => /timeout=600s, pot=yes/.test(entry.text)));

  const active = addVideoUrl("https://www.twitch.tv/videos/456", userId);
  const partial = path.join(VIDEOS_DIR, active.video_id, "source.mp4.part");
  for (let i = 0; i < 200 && !fs.existsSync(partial); i++) await delay(25);
  assert.ok(fs.existsSync(partial));
  assert.equal(getAdminQueue("download@example.test", "download", "processing", 1).items[0].job_id, active.job_id);
  assert.equal(cancelQueueItem("video", active.video_id, true, active.job_id), true);
  for (let i = 0; i < 200 && fs.existsSync(partial); i++) await delay(25);
  assert.equal(fs.existsSync(partial), false);
  assert.equal(db.jobs.get(active.job_id)?.status, "cancelled");
  assert.equal(db.videos.get(active.video_id)?.status, "draft");
  assert.equal(db.videos.get(active.video_id)?.active_job_id, null);

  process.env.CUTSO_DOWNLOAD_TIMEOUT = "1";
  const twitch = await download("https://www.twitch.tv/videos/123");
  assert.equal(twitch.job.error, "The download exceeded the server time limit.");
  assert.equal(twitch.job.error_detail, "yt-dlp timed out after 1s");
  assert.ok(twitch.job.logs?.some((entry) => /timeout=1s, pot=no/.test(entry.text)));
  assert.equal(fs.existsSync(path.join(VIDEOS_DIR, twitch.videoId, "source.mp4.part")), false);
});
