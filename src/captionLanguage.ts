import { createHash } from "node:crypto";
import type { Transcript } from "./models.js";

export const pendingCaptionWarning = "Waiting for the MCP client to translate the subtitles.";

export function matchesCaptionLanguage(actual: string | undefined, target: string | undefined) {
  if (!actual || !target) return false;
  const tag = actual.toLowerCase().replace(/-orig$/, "");
  return tag === target || tag.startsWith(target + "-");
}

export function transcriptRevision(transcript: Transcript) {
  return createHash("sha256").update(JSON.stringify(transcript)).digest("hex");
}

export function translatedTranscript(source: Transcript, language: string, texts: unknown): Transcript {
  if (!Array.isArray(texts) || !texts.length || texts.length !== source.segments.length ||
      texts.some(text => typeof text !== "string" || !text.trim())) {
    throw new Error("Expected one nonempty translated string per source segment");
  }
  return { ...source, shareable: undefined, language, segments: source.segments.map((segment, index) => ({
    ...segment, text: texts[index].trim(), words: [],
  })) };
}
