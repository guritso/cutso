import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mediaFormatSelector, youtubeCaptionTracks, matchesCaptionLanguage, translatedTranscript } from "../src/captionLanguage.js";
import type { Transcript } from "../src/models.js";

test("caption language accepts regional tracks and keeps segment timing on translation", () => {
  assert.ok(matchesCaptionLanguage("pt-BR", "pt"));
  assert.ok(!matchesCaptionLanguage("es", "pt"));
  const source: Transcript = { language: "en", duration: 3, segments: [
    { text: "Hello", start: 1, end: 3, words: [{ w: "Hello", start: 1, end: 3 }] },
  ] };
  assert.deepEqual(translatedTranscript(source, "pt", ["Olá"]).segments,
    [{ text: "Olá", start: 1, end: 3, words: [] }]);
  for (const invalid of [[], [""], ["Olá", "extra"]]) {
    assert.throws(() => translatedTranscript(source, "pt", invalid));
  }
  assert.equal(source.segments[0].words[0].w, "Hello");
});

test("YouTube tries matching manual captions, original ASR and then regular automatic captions", () => {
  const manual = ["pt", "en-US", "en"];
  const automatic = ["pt-orig", "en", "en-GB", "en-orig"];
  assert.deepEqual(youtubeCaptionTracks(manual, automatic, "en"), [
    { tag: "en", automatic: false }, { tag: "en-US", automatic: false },
    { tag: "en-orig", automatic: true }, { tag: "en", automatic: true }, { tag: "en-GB", automatic: true },
  ]);
  assert.deepEqual(youtubeCaptionTracks([], automatic, "en-US").map(track => track.tag), ["en-orig", "en"]);
  assert.deepEqual(youtubeCaptionTracks([], automatic, "it"), []);
  assert.deepEqual(youtubeCaptionTracks([], automatic), []);
  assert.deepEqual(youtubeCaptionTracks([], ["pt", "en-orig"]), [{ tag: "en-orig", automatic: true }]);
});

test("yt-dlp selects requested audio before original, including when the best combined format is dubbed", t => {
  if (spawnSync("yt-dlp", ["--version"]).error) return t.skip("yt-dlp is unavailable");
  const dir = mkdtempSync(join(tmpdir(), "cutso-audio-formats-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "formats.json");
  const common = { url: "https://example.org/media", ext: "mp4", vcodec: "avc1", acodec: "none", height: 1080 };
  const audio = { url: common.url, ext: "m4a", vcodec: "none", acodec: "aac" };
  writeFileSync(file, JSON.stringify({ id: "fixture", title: "Test", extractor: "fixture", webpage_url: common.url, formats: [
    { ...common, format_id: "picture" },
    { ...common, format_id: "combined", acodec: "aac", language: "fr" },
    { ...audio, format_id: "english", language: "en-US", format_note: "English original", abr: 64 },
    { ...audio, format_id: "portuguese", language: "pt-BR", abr: 128 },
  ] }));
  for (const [request, expected] of [[undefined, "english"], ["pt", "portuguese"], ["it", "english"]] as const) {
    const result = execFileSync("yt-dlp", ["--ignore-config", "--no-check-formats", "--load-info-json", file,
      "-f", mediaFormatSelector(true, request), "--simulate", "--print", "%(format_id)s"], { encoding: "utf8" });
    assert.equal(result.trim(), `picture+${expected}`);
  }
});
