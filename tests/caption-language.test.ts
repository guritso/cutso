import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesCaptionLanguage, translatedTranscript } from "../src/captionLanguage.js";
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
