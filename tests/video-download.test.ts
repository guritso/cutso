import assert from "node:assert/strict";
import dns from "node:dns/promises";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";

test("URL jobs reuse eligible media and preserve download failure details", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cutso-download-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  fs.mkdirSync(bin);
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://pot.example.test/ping") return new Response("ok");
    return new Response(null, { headers: { "content-type": "text/html" } });
  });
  const lookup = dns.lookup;
  t.mock.method(dns, "lookup", (hostname: string, options: { all: true }) => {
    if (["www.youtube.com.", "www.douyin.com.", "www.ixigua.com."].includes(hostname)) return Promise.reject(new Error("Fixture metadata comes from yt-dlp"));
    return lookup(hostname, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  process.env.CUTSO_DATA = directory;
  process.env.CUTSO_PYTHON = path.join(bin, "python-fixture");
  process.env.CUTSO_ALLOW_REGISTRATION = "1";
  process.env.CUTSO_MAINTENANCE = "0";
  process.env.CUTSO_POT_PROVIDER_URL = "https://pot.example.test";
  process.env.PATH = bin + path.delimiter + process.env.PATH;
  delete process.env.CUTSO_DOWNLOAD_TIMEOUT;

  fs.writeFileSync(path.join(bin, "yt-dlp"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const url = args.at(-1);
if (!args.includes("--version")) {
  const assert = require("node:assert/strict");
  assert.ok(args.includes("--ignore-config"));
  const proxy = new URL(args[args.indexOf("--proxy") + 1]);
  assert.equal(proxy.protocol, "http:");
  assert.equal(proxy.hostname, "127.0.0.1");
  assert.ok(proxy.port);
  assert.ok(args.includes("ffmpeg_i:-protocol_whitelist pipe"));
}
if (url.includes("douyin.com")) {
  const cookieIndex = args.indexOf("--cookies");
  if (cookieIndex === -1) {
    console.error("ERROR: [Douyin] Fresh cookies (not necessarily logged in) are needed");
    process.exit(1);
  }
  const assert = require("node:assert/strict");
  const file = args[cookieIndex + 1];
  const contents = fs.readFileSync(file, "utf8");
  assert.ok(contents.includes("#HttpOnly_.douyin.com"));
  assert.ok(contents.includes("verification_fixture"));
  assert.ok(!contents.includes("youtube.com"));
  assert.ok(!contents.includes("fake-douyin.com"));
  fs.appendFileSync(process.env.CUTSO_DATA + "/cookie-fixtures", JSON.stringify(file) + String.fromCharCode(10));
  if (args.includes("--dump-single-json")) {
    console.log(JSON.stringify({ title: "示例视频", duration: 19, formats: [{}] }));
  } else {
    fs.writeFileSync(args[args.indexOf("-o") + 1], Buffer.alloc(4096, 42));
  }
} else if (url.includes("ixigua.com")) {
  const assert = require("node:assert/strict");
  assert.equal(url, "https://www.ixigua.com/123456/");
  assert.ok(!args.includes("--cookies"));
  console.log(JSON.stringify({ title: "Xigua sample", duration: 19, formats: [{}] }));
} else if (args.includes("--version")) {
  console.log("test-version");
} else if (args.includes("--no-download")) {
  console.log(JSON.stringify({ title: "Test VOD", duration: 8940, formats: [{}] }));
} else if (args.includes("MANUAL=%(subtitles|)l")) {
  console.log("MANUAL=en");
  console.log("AUTO=pt-orig, en, pt, en-orig");
} else if (args.includes("--skip-download") && url.includes("cachetest01")) {
  const tag = args[args.indexOf("--sub-langs") + 1];
  if (args.includes("--write-subs")) {
    console.error("ERROR: Unable to download video subtitles: HTTP Error 429: Too Many Requests");
    process.exit(1);
  }
  require("node:assert/strict").ok(args.includes("--write-auto-subs"));
  require("node:assert/strict").equal(args[args.indexOf("--sub-format") + 1], "json3/srv1/vtt/srt");
  const track = args[args.indexOf("-o") + 1].replace("%(ext)s", tag + ".json3");
  fs.writeFileSync(track, JSON.stringify({ events: [
    { tStartMs: 1000, dDurationMs: 5000, segs: tag === "en-orig" ? [
      { utf8: "Cached" }, { utf8: " sample", tOffsetMs: 300 }
    ] : [{ utf8: "Amostra" }] },
    { tStartMs: 1500, dDurationMs: 4500, segs: [{ utf8: String.fromCharCode(10) }] },
  ] }));
} else if (url.includes("cachetest01")) {
  const format = args[args.indexOf("-f") + 1];
  console.log("CUTSO_AUDIO=" + (format.includes("^pt") ? "pt-BR" : format.includes("^fr") ? "fr-FR" : "en-US"));
  console.log("CUTSO_FORMATS=616+140-20");
  console.log("CUTSO_POSTPROCESS:ModifyChapters:started");
  console.log("CUTSO_DL:616:downloading:100.0:0:695:0");
  setTimeout(() => console.log("CUTSO_DL:616:downloading:22.139:150:695:80.23"), 100);
  setTimeout(() => console.log("CUTSO_DL:616:downloading:50.123:350:695:50.1"), 200);
  setTimeout(() => console.log("CUTSO_DL:616:finished:100.0:695:695:0"), 300);
  setTimeout(() => console.log("CUTSO_DL:140-20:downloading:30.25:0:0:2.5"), 400);
  setTimeout(() => console.log("CUTSO_DL:140-20:finished:100.0:0:0:0"), 500);
  setTimeout(() => console.log("CUTSO_POSTPROCESS:Merger:started"), 600);
  setTimeout(() => {
    fs.writeFileSync(args[args.indexOf("-o") + 1], Buffer.alloc(4096, 42));
  }, 700);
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

  const { addVideoUrl, cancelQueueItem, findDownloadedVideo, getAdminQueue, probeUrlMetadata, startTranscription, validateAndSanitizeAnalysisOptions } = await import("../src/services.js");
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
  delete process.env.CUTSO_DOWNLOAD_TIMEOUT;
  fs.writeFileSync(path.join(bin, "ffprobe"), `#!${process.execPath}
console.log(JSON.stringify({ format: { duration: "8940" }, streams: [{ codec_type: "video", height: 720 }] }));
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "python-fixture"), `#!${process.execPath}
if (!process.argv.includes("-c")) {
  const lang = process.argv[process.argv.indexOf("--language") + 1];
  require("node:assert/strict").ok(["fr", "en"].includes(lang));
  const text = lang === "fr" ? "Bonjour" : "Whisper";
  console.log(JSON.stringify({ language: lang, segments: [{ start: 0, end: 2, text, words: [{ w: text, start: 0.1, end: 0.6 }] }] }));
}
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "ffmpeg"), `#!${process.execPath}
if (process.argv.at(-1).endsWith(".wav")) require("node:fs").writeFileSync(process.argv.at(-1), Buffer.alloc(4096));
`, { mode: 0o755 });

  const otherUser = register("other-download@example.test", "test-password");
  const url = "https://www.youtube.com/watch?v=cachetest01";
  const alias = "https://youtu.be/cachetest01?si=tracking";
  const progressSamples: { progress: number; message: string }[] = [];
  async function saveDraft(owner: number, link: string, options: Parameters<typeof addVideoUrl>[2] = {}) {
    const { video_id, job_id } = addVideoUrl(link, owner, { ...options, save_as_draft: true });
    for (let i = 0; i < 250; i++) {
      const video = db.videos.get(video_id);
      const job = db.jobs.get(job_id);
      if (job?.message) progressSamples.push({ progress: job.progress, message: job.message });
      if (video?.status === "draft" && video.path) return { ...video, path: video.path };
      if (video?.status === "failed") assert.fail(video.error ?? "Download failed");
      await delay(25);
    }
    assert.fail("Video draft did not finish");
  }

  assert.equal((await probeUrlMetadata("https://www.ixigua.com/123456", userId)).title, "Xigua sample");
  const douyin = "https://www.douyin.com/video/123456";
  const { getMediaCookies, saveUserCookies, updatePlatformCookies, getYouTubeAccessInfo, addCookieEntry, listCookieEntries, removeCookieEntry } = await import("../src/cookies.js");
  await assert.rejects(probeUrlMetadata(douyin, userId), /needs fresh cookies/);
  const cookieLine = (domain: string, name: string) => [domain, "TRUE", "/", "TRUE", "0", name, "fixture"].join("\t");
  saveUserCookies(userId, [
    cookieLine("#HttpOnly_.douyin.com", "verification_fixture"),
    cookieLine(".fake-douyin.com", "other_fixture"),
  ].join("\n"));
  assert.equal(getMediaCookies("youtube.com", userId), undefined);
  updatePlatformCookies(userId, "youtube", cookieLine(".youtube.com", "youtube_fixture"));
  updatePlatformCookies(userId, "xigua", cookieLine(".ixigua.com", "xigua_fixture"));
  assert.deepEqual((await getYouTubeAccessInfo(userId)).personal_platforms.sort(), ["douyin", "xigua", "youtube"]);
  assert.throws(() => updatePlatformCookies(userId, "douyin", cookieLine(".ixigua.com", "wrong")), /No matching/);
  updatePlatformCookies(userId, "xigua", null);
  assert.equal(getMediaCookies("ixigua.com", userId), undefined);
  assert.match(getMediaCookies("youtube.com", userId)!, /youtube_fixture/);
  const existing = listCookieEntries(userId);
  assert.ok(existing.some(entry => entry.id === "legacy"));
  addCookieEntry(userId, "Second account", cookieLine(".douyin.com", "second_account"));
  const [newEntry] = listCookieEntries(userId);
  assert.deepEqual(Object.keys(newEntry).sort(), ["id", "name"]);
  assert.equal(newEntry.name, "Second account");
  assert.match(getMediaCookies("douyin.com", userId)!, /second_account/);
  assert.doesNotMatch(getMediaCookies("douyin.com", userId)!, /verification_fixture/);
  removeCookieEntry(otherUser, newEntry.id);
  assert.equal(listCookieEntries(userId)[0].id, newEntry.id);
  removeCookieEntry(userId, newEntry.id);
  addCookieEntry("server", "Global A", cookieLine(".douyin.com", "global_a"));
  addCookieEntry("server", "Global B", cookieLine(".douyin.com", "global_b"));
  const [secondGlobal, firstGlobal] = listCookieEntries("server");
  assert.match(getMediaCookies("douyin.com", otherUser)!, /global_b/);
  assert.match(getMediaCookies("douyin.com", userId)!, /verification_fixture/);
  removeCookieEntry("server", secondGlobal.id);
  assert.match(getMediaCookies("douyin.com", otherUser)!, /global_a/);
  removeCookieEntry("server", firstGlobal.id);
  assert.equal(getMediaCookies("douyin.com", otherUser), undefined);
  assert.deepEqual(listCookieEntries(userId), existing);
  assert.equal((await probeUrlMetadata(douyin, userId)).title, "示例视频");
  const douyinDraft = await saveDraft(userId, douyin, { skip_transcription: true });
  assert.equal(douyinDraft.shareable_source, false);
  const cookieFiles = fs.readFileSync(path.join(directory, "cookie-fixtures"), "utf8").trim().split("\n");
  assert.equal(cookieFiles.length, 2);
  for (const file of cookieFiles) assert.equal(fs.existsSync(JSON.parse(file)), false);

  const source = await saveDraft(userId, url, { trim_end: 120, skip_transcription: true });
  for (const equivalent of [
    alias,
    "https://m.youtube.com/watch?v=cachetest01&feature=youtu.be",
    "https://www.youtube.com/shorts/cachetest01",
    "https://www.youtube.com/live/cachetest01",
    "https://www.youtube-nocookie.com/embed/cachetest01",
  ]) {
    assert.equal(findDownloadedVideo(equivalent, userId)?.id, source.id);
  }
  assert.equal(findDownloadedVideo("https://notyoutube.com/watch?v=cachetest01", userId), undefined);
  assert.equal(findDownloadedVideo(url, otherUser), undefined);

  const partialVideo = db.videos.get(source.id)!;
  partialVideo.duration = 120;
  db.videos.update(partialVideo);
  progressSamples.length = 0;
  const fresh = await saveDraft(otherUser, url);
  assert.ok(fresh.logs?.some((entry) => entry.text.startsWith("yt-dlp: downloaded")));
  assert.equal(fresh.duration, 8940);
  const firstDownload = progressSamples.find(sample => /^downloading video \(\d+%\)$/.test(sample.message));
  assert.equal(firstDownload?.progress, 18, "The HLS initialization fragment must not advance the job to 44%");
  assert.ok(progressSamples.some(sample => sample.progress > 18 && sample.progress < 44 && sample.message.startsWith("downloading video (")));
  const nextStream = progressSamples.findIndex(sample => sample.message === "downloading another media stream");
  const finalizing = progressSamples.findIndex(sample => sample.message === "finalizing download");
  assert.ok(nextStream >= 0 && finalizing > nextStream, "Finalizing must follow the audio transfer");
  assert.equal(progressSamples[finalizing].progress, 47);

  // The first cached media file has no transcript. The second one does.
  partialVideo.duration = 8940;
  db.videos.update(partialVideo);

  const thirdUser = register("third-download@example.test", "test-password");
  const reused = await saveDraft(thirdUser, alias);
  assert.ok(reused.logs?.some((entry) => entry.text === "Reused cached source media"));
  assert.equal(reused.user_id, thirdUser);
  assert.notEqual(reused.path, fresh.path);
  assert.deepEqual(fs.readFileSync(reused.path), fs.readFileSync(fresh.path));
  assert.ok(reused.logs?.some((entry) => entry.text === "Reused cached transcript"));
  assert.equal(db.transcripts.get(reused.id)?.segments[0]?.text, "Cached sample");
  assert.equal(db.transcripts.get(reused.id)?.caption_format, "json3");
  assert.equal(db.transcripts.get(reused.id)?.segments[0]?.words[1]?.start, 1.3);
  assert.deepEqual(db.transcripts.get(reused.id), db.transcripts.get(fresh.id));
  const currentTranscript = db.transcripts.get(reused.id)!;
  db.transcripts.set(reused.id, { ...currentTranscript, caption_format: undefined });
  assert.equal(findDownloadedVideo(alias, thirdUser), undefined, "Legacy YouTube timings must not be reused");
  db.transcripts.set(reused.id, currentTranscript);

  assert.ok(fresh.logs?.some(entry => entry.text.includes("Caption download failed (en):") && entry.text.includes("429")));
  assert.equal(fresh.audio_language, "en-US");
  assert.equal(findDownloadedVideo(alias, thirdUser, "pt"), undefined);
  const portuguese = await saveDraft(thirdUser, alias, { caption_language: "pt" });
  assert.equal(portuguese.audio_language, "pt-BR");
  assert.equal(findDownloadedVideo(alias, thirdUser, "pt")?.id, portuguese.id);
  assert.equal(findDownloadedVideo(alias, thirdUser)?.id, reused.id);
  assert.equal(db.transcripts.get(portuguese.id)?.language, "pt");
  assert.equal(db.transcripts.get(portuguese.id)?.source, "youtube");
  assert.ok(portuguese.logs?.some(entry => entry.text.includes("automatic caption track pt-orig")));

  const french = await saveDraft(thirdUser, alias, { caption_language: "fr" });
  const whisper = db.transcripts.get(french.id);
  assert.equal(french.audio_language, "fr-FR");
  assert.equal(whisper?.language, "fr");
  assert.equal(whisper?.source, "whisper");
  assert.ok(french.logs?.some(entry => entry.text.includes("No matching YouTube caption track (language=fr)")));

  assert.throws(() => validateAndSanitizeAnalysisOptions({ force_whisper: true, skip_transcription: true }), /Cannot force Whisper/);
  assert.equal(findDownloadedVideo(alias, thirdUser, undefined, true), undefined);
  const forced = await saveDraft(thirdUser, alias, { force_whisper: true });
  assert.ok(forced.logs?.some(entry => entry.text === "Reused cached source media"));
  assert.ok(forced.logs?.some(entry => entry.text === "Using local Whisper as requested"));
  assert.ok(!forced.logs?.some(entry => entry.text === "Reused cached transcript" || entry.text === "Checking YouTube captions first..."));
  assert.equal(db.transcripts.get(forced.id)?.source, "whisper");
  assert.equal(findDownloadedVideo(alias, thirdUser, undefined, true)?.id, forced.id);
  const reTranscribe = startTranscription(reused.id, thirdUser, { force_whisper: true });
  for (let i = 0; i < 250 && db.jobs.get(reTranscribe.job_id)?.status !== "done"; i++) await delay(25);
  assert.equal(db.jobs.get(reTranscribe.job_id)?.status, "done");
  assert.equal(db.transcripts.get(reused.id)?.source, "whisper");
  assert.equal(db.videos.get(reused.id)?.options.force_whisper, true);
  assert.ok(!db.jobs.get(reTranscribe.job_id)?.logs?.some(entry => entry.text === "Checking YouTube captions first..."));

  const skipped = await saveDraft(thirdUser, alias, { skip_transcription: true });
  assert.ok(skipped.logs?.some((entry) => entry.text === "Reused cached source media"));
  assert.deepEqual(db.transcripts.get(skipped.id)?.segments, []);
});
