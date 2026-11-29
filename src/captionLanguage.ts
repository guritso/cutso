import { createHash } from "node:crypto";
import type { Transcript } from "./models.js";

export const pendingCaptionWarning = "Waiting for the MCP client to translate the subtitles.";

export function matchesCaptionLanguage(actual: string | undefined, target: string | undefined) {
  if (!actual || !target) return false;
  const tag = actual.toLowerCase().replace(/-orig$/, "");
  const requested = target.toLowerCase();
  return tag === requested || tag.startsWith(requested + "-") || requested.startsWith(tag + "-");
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

export function youtubeCaptionTracks(manual: string[], automatic: string[], language?: string) {
  const originals = automatic.filter(tag => tag.endsWith("-orig"));
  const target = language || (originals.length === 1 ? originals[0].slice(0, -5) : undefined);
  if (!target) return [];
  const normalized = target.toLowerCase();
  const base = normalized.split("-")[0];
  function matching(tags: string[], original = false) {
    const rank = (tag: string) => {
      const lang = tag.toLowerCase().replace(/-orig$/, "");
      if (lang === normalized) return 0;
      if (lang === base) return 1;
      return matchesCaptionLanguage(lang, normalized) ? 2 : 3;
    };
    return tags.filter(tag => /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(tag)
      && tag.endsWith("-orig") === original && rank(tag) < 3).sort((a, b) => rank(a) - rank(b));
  }
  return [
    ...matching(manual).map(tag => ({ tag, automatic: false })),
    ...matching(automatic, true).map(tag => ({ tag, automatic: true })),
    ...matching(automatic).map(tag => ({ tag, automatic: true })),
  ];
}

export function mediaFormatSelector(youtube: boolean, language?: string) {
  const protocol = "[protocol~='^(https|m3u8(_native)?|http_dash_segments(_generator)?)$']";
  const filters: string[] = [];
  if (youtube) {
    if (language) {
      const tag = language.toLowerCase();
      filters.push(`[language~='(?i)^${tag}(?:-|$)']`);
      if (tag.includes("-")) filters.push(`[language=${tag.split("-")[0]}]`);
    }
    filters.push("[format_note*='original']");
  }
  const options = filters.flatMap(filter => [
    `bv[height<=1080][ext=mp4]${protocol}+ba${filter}[ext=m4a]${protocol}`,
    `bv[height<=1080]${protocol}+ba${filter}${protocol}`,
    `b[height<=1080]${filter}${protocol}`,
    `bv${protocol}+ba${filter}${protocol}`,
    `b${filter}${protocol}`,
  ]);
  return [...options,
    `bv*[height<=1080][ext=mp4]${protocol}+ba[ext=m4a]${protocol}`,
    `bv*[height<=1080]${protocol}+ba${protocol}`, `b[height<=1080]${protocol}`,
    `bv*${protocol}+ba${protocol}`, `b${protocol}`,
  ].join("/");
}
