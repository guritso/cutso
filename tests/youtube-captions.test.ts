import assert from "node:assert/strict";
import { test } from "node:test";
import { parseYouTubeJson3 } from "../src/youtubeCaptions.js";

test("JSON3 uses word offsets rather than the overlapping cue display duration", () => {
  const cue = { tStartMs: 1000, dDurationMs: 6500, segs: [
    { utf8: ">> Hello" }, { utf8: " there friend", tOffsetMs: 600 }, { utf8: " again", tOffsetMs: 1000 },
  ] };
  const transcript = parseYouTubeJson3(JSON.stringify({ events: [
    cue,
    { tStartMs: 1500, dDurationMs: 6000, segs: [{ utf8: "\n" }] },
    cue,
    { tStartMs: 2300, dDurationMs: 6000, segs: [{ utf8: "again" }, { utf8: " today", tOffsetMs: 400 }] },
  ] }), "en", 12)!;
  assert.equal(transcript.caption_format, "json3");
  assert.equal(transcript.segments.length, 2);
  assert.deepEqual(transcript.segments.map(segment => segment.text), ["Hello there friend again", "again today"]);
  const words = transcript.segments.flatMap(segment => segment.words);
  assert.deepEqual(words.map(word => word.w), ["Hello", "there", "friend", "again", "again", "today"]);
  assert.deepEqual(words.map(word => Math.round(word.start * 1000)), [1000, 1600, 1800, 2000, 2300, 2700]);
  assert.ok(transcript.segments[0].end <= transcript.segments[1].start + 0.00001);
  assert.equal(transcript.duration, 12);
  assert.equal(parseYouTubeJson3("not JSON", "en", 0), null);
});
