import type { Transcript, TranscriptSegment, TranscriptWord } from "./models.js";

interface CaptionEvent {
  tStartMs?: number;
  dDurationMs?: number;
  segs?: Array<{ utf8?: string; tOffsetMs?: number }>;
}

/** JSON3 provides chunk starts; display durations often include subsequent lines. */
export function parseYouTubeJson3(raw: string, language: string, duration: number): Transcript | null {
  let events: CaptionEvent[];
  try {
    events = JSON.parse(raw)?.events;
    if (!Array.isArray(events)) return null;
  } catch {
    return null;
  }
  const seenRows = new Set<string>();
  const rows = events.flatMap(event => {
    if (!Number.isFinite(event.tStartMs) || !Array.isArray(event.segs)) return [];
    const start = event.tStartMs! / 1000;
    const end = start + Math.max(0.05, (event.dDurationMs || 0) / 1000);
    const chunks: Array<{ start: number; tokens: string[] }> = [];
    for (const seg of event.segs) {
      const tokens = (seg.utf8 || "").split(/\s+/).filter(w => w && w !== ">>");
      if (!tokens.length) continue;
      const offset = Number.isFinite(seg.tOffsetMs) ? seg.tOffsetMs! / 1000 : undefined;
      const previous = chunks.at(-1);
      const time = offset === undefined ? previous?.start ?? start : start + offset;
      if (previous && time === previous.start) previous.tokens.push(...tokens);
      else chunks.push({ start: time, tokens });
    }
    if (!chunks.length) return [];
    const signature = JSON.stringify(chunks);
    if (seenRows.has(signature)) return [];
    seenRows.add(signature);
    return [{ start, end, chunks }];
  }).sort((a, b) => a.start - b.start);

  const segments: TranscriptSegment[] = [];
  // Deduplicate repeated rolling captions at the same spoken position, not
  // repeated words that were actually spoken at different times.
  const seen = new Map<string, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const nextStart = rows[i + 1]?.chunks[0].start ?? Infinity;
    const words: TranscriptWord[] = [];
    for (let j = 0; j < row.chunks.length; j++) {
      const chunk = row.chunks[j];
      const next = row.chunks[j + 1]?.start;
      // Interpolate only within a multiword chunk. For the final chunk use
      // the next cue's speech start rather than its overlapping display time.
      const boundary = next !== undefined && next > chunk.start
        ? next
        : Math.min(row.end, nextStart > chunk.start ? nextStart : row.end,
            chunk.start + Math.max(0.3, chunk.tokens.length * 0.4));
      const step = Math.max(0.05, (boundary - chunk.start) / chunk.tokens.length);
      chunk.tokens.forEach((w, k) => {
        const start = chunk.start + k * step;
        const key = w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
        if (key && seen.get(key)?.some(time => Math.abs(time - start) <= 0.05)) return;
        words.push({ w, start, end: start + step });
      });
    }
    for (const word of words) {
      const key = word.w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      if (!key) continue;
      const times = seen.get(key) || [];
      times.push(word.start);
      seen.set(key, times);
    }
    if (words.length) segments.push({
      start: words[0].start,
      end: Math.max(...words.map(word => word.end)),
      text: words.map(word => word.w).join(" "),
      words,
    });
  }
  if (!segments.length) return null;
  return {
    language,
    duration: Math.max(duration || 0, ...segments.map(segment => segment.end)),
    source: "youtube",
    caption_format: "json3",
    segments,
  };
}
