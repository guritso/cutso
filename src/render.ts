import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { lastLine } from "./log.js";
import type { LayoutSegment, Transcript, TranscriptWord } from "./store.js";
import { LOCAL_MEDIA_INPUT } from "./mediaInput.js";

const W = 1080;
const H = 1920;
const TERMINAL = /[.!?…]$/;

export const CAPTION_SIZES: Record<"sm" | "md" | "lg" | "xl", number> = {
  sm: 50,
  md: 64,
  lg: 78,
  xl: 94,
};

function resolveCaptionFontSize(captionSize?: string | number, fallback = 64): number {
  if (typeof captionSize === "number" && Number.isFinite(captionSize)) {
    return Math.round(Math.max(36, Math.min(112, captionSize)));
  }
  if (captionSize === "sm" || captionSize === "md" || captionSize === "lg" || captionSize === "xl") {
    return CAPTION_SIZES[captionSize];
  }
  return fallback;
}

const STYLE_COLORS: Record<string, string> = {
  yellow: "&H0000E5FF&",
  white: "&H00FFFFFF&",
  violet: "&H00FF9E9C&",
};

function tsCs(csTotal: number): string {
  const safeCs = Math.max(0, Math.round(csTotal));
  const h = Math.floor(safeCs / 360000);
  const m = Math.floor((safeCs % 360000) / 6000);
  const s = Math.floor((safeCs % 6000) / 100);
  const cs = safeCs % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function cleanWord(w: string, upper: boolean): string {
  const cleaned = w.replace(/[{}\\]/g, "");
  return upper ? cleaned.toUpperCase() : cleaned;
}

function cleanAssText(text: string): string {
  return text.replace(/[{}\\]/g, "").replace(/\s+/g, " ").trim();
}

const MIN_TITLE_FONT = 40;
const MAX_TITLE_FONT = 104;
const TITLE_MAX_WIDTH = 960;

function estimateCharWidthRatio(ch: string): number {
  if (" .,:;!|'`iIljtf".includes(ch)) return 0.34;
  if ("r-()[]{}/\\".includes(ch)) return 0.42;
  if ("mwMW".includes(ch)) return 0.92;
  if (ch >= "A" && ch <= "Z") {
    return "JLEFPSTZ?".includes(ch) ? 0.64 : 0.76;
  }
  if ("ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝ".includes(ch)) return 0.76;
  return 0.59;
}

function estimateTextWidth(text: string, fontSize: number): number {
  let units = 0;
  for (const ch of text) {
    units += estimateCharWidthRatio(ch);
  }
  // Small kerning/bold margin to avoid touching the edges
  return units * fontSize * 1.04;
}

function splitWordsIntoLines(words: string[], targetLines: number): string[] {
  if (words.length === 0) return [];
  const n = Math.min(Math.max(1, targetLines), words.length);
  if (n === 1) return [words.join(" ")];

  const wordUnits = words.map((w) => {
    let u = 0;
    for (const ch of w) u += estimateCharWidthRatio(ch);
    return u;
  });
  const spaceUnit = estimateCharWidthRatio(" ");

  const lineUnits = (i: number, j: number): number => {
    let sum = 0;
    for (let k = i; k < j; k++) sum += wordUnits[k];
    return sum + Math.max(0, j - i - 1) * spaceUnit;
  };

  if (n === 2) {
    let bestSplit = 1;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let s = 1; s < words.length; s++) {
      const w1 = lineUnits(0, s);
      const w2 = lineUnits(s, words.length);
      const score = Math.max(w1, w2) * 10 + Math.abs(w1 - w2);
      if (score < bestScore) {
        bestScore = score;
        bestSplit = s;
      }
    }
    return [words.slice(0, bestSplit).join(" "), words.slice(bestSplit).join(" ")];
  }

  // n === 3
  let bestS1 = 1;
  let bestS2 = 2;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let s1 = 1; s1 < words.length - 1; s1++) {
    for (let s2 = s1 + 1; s2 < words.length; s2++) {
      const w1 = lineUnits(0, s1);
      const w2 = lineUnits(s1, s2);
      const w3 = lineUnits(s2, words.length);
      const maxW = Math.max(w1, w2, w3);
      const minW = Math.min(w1, w2, w3);
      const score = maxW * 10 + (maxW - minW);
      if (score < bestScore) {
        bestScore = score;
        bestS1 = s1;
        bestS2 = s2;
      }
    }
  }
  return [
    words.slice(0, bestS1).join(" "),
    words.slice(bestS1, bestS2).join(" "),
    words.slice(bestS2).join(" "),
  ];
}

function fitTitleLayout(
  rawTitle: string,
  maxWidth = TITLE_MAX_WIDTH
): { lines: string[]; fontSize: number } {
  const clean = cleanAssText(rawTitle);
  if (!clean) return { lines: [], fontSize: MAX_TITLE_FONT };
  const words = clean.split(" ").filter(Boolean);
  if (words.length === 0) return { lines: [], fontSize: MAX_TITLE_FONT };

  let best: { lines: string[]; fontSize: number; score: number } | null = null;
  const maxLines = Math.min(3, words.length);

  for (let numLines = 1; numLines <= maxLines; numLines++) {
    const candidateLines = splitWordsIntoLines(words, numLines);
    const maxUnits = Math.max(
      ...candidateLines.map((ln) => estimateTextWidth(ln, 1))
    );
    const rawFit = maxUnits > 0 ? Math.floor(maxWidth / maxUnits) : MAX_TITLE_FONT;
    const fontSize = Math.max(MIN_TITLE_FONT, Math.min(MAX_TITLE_FONT, rawFit));
    // Prefer fewer lines (one full line for short titles; 2–3 for medium or long titles)
    const linePenalty = numLines === 1 ? 0 : numLines === 2 ? 18 : 24;
    const overflowPenalty = rawFit < MIN_TITLE_FONT ? (MIN_TITLE_FONT - rawFit) * 4 : 0;
    const score = fontSize - linePenalty - overflowPenalty;
    if (!best || score > best.score) {
      best = { lines: candidateLines, fontSize, score };
    }
  }

  return {
    lines: best ? best.lines : [clean],
    fontSize: best ? best.fontSize : 64,
  };
}

/**
 * Choose one break point for two balanced lines throughout the block,
 * preventing the text from switching between one and two lines during word-by-word animation.
 */
function pickTwoLineSplit(words: string[], maxLineChars: number): number | null {
  if (words.length < 2) return null;
  const full = words.join(" ");
  if (full.length <= maxLineChars) return null;

  let bestIdx = 1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let split = 1; split < words.length; split++) {
    const l1 = words.slice(0, split).join(" ").length;
    const l2 = words.slice(split).join(" ").length;
    const overflow = Math.max(0, l1 - maxLineChars) + Math.max(0, l2 - maxLineChars);
    const imbalance = Math.abs(l1 - l2);
    const score = overflow * 100 + imbalance;
    if (score < bestScore) {
      bestScore = score;
      bestIdx = split;
    }
  }
  return bestIdx;
}

function twoLineMaxLen(words: string[], maxLineChars: number): number {
  const fullLen = words.join(" ").length;
  if (fullLen <= maxLineChars) return fullLen;
  if (words.length < 2) return fullLen;
  const split = pickTwoLineSplit(words, maxLineChars) ?? 1;
  const l1 = words.slice(0, split).join(" ").length;
  const l2 = words.slice(split).join(" ").length;
  return Math.max(l1, l2);
}

export function buildAss(
  transcript: Transcript,
  start: number,
  end: number,
  options: {
    upper?: boolean;
    captions?: boolean;
    captionStyle?: "yellow" | "white" | "violet";
    captionPosition?: "auto" | "center" | "bottom";
    splitRanges?: number[][];
    captionSize?: "sm" | "md" | "lg" | "xl";
    font?: string;
    size?: number;
    marginV?: number;
    titleText?: string;
    showTitle?: boolean;
    titlePosition?: "top" | "center" | "bottom";
    titleDuration?: "always" | "start";
    titleBackground?: "none" | "dark" | "accent";
    showCredits?: boolean;
    creditsText?: string;
  } = {}
): string {
  const clipDur = Math.max(0.1, end - start);
  const clipEndCs = Math.max(10, Math.round(clipDur * 100));
  const upper = options.upper ?? true;
  const captionsEnabled = options.captions ?? true;
  const font = options.font ?? "DejaVu Sans";
  const size = options.size ?? resolveCaptionFontSize(options.captionSize, CAPTION_SIZES.md);
  const centeredRanges = (options.splitRanges ?? []).map(range => range.map(frame => Math.round(frame * 100 / 30)));
  const marginV = options.marginV ?? 460;
  const highlight = STYLE_COLORS[options.captionStyle ?? "yellow"] ?? STYLE_COLORS.yellow;

  const lines: string[] = [];

  if (captionsEnabled) {
    const rawWords: TranscriptWord[] = [];
    for (const seg of transcript.segments ?? []) {
      let segWords = seg.words ?? [];
      if (segWords.length === 0 && seg.text) {
        const parts = seg.text.trim().split(/\s+/).filter(Boolean);
        const wDur = (seg.end - seg.start) / Math.max(parts.length, 1);
        segWords = parts.map((p, idx) => ({
          w: p,
          start: seg.start + idx * wDur,
          end: seg.start + (idx + 1) * wDur,
        }));
      }
      for (const w of segWords) {
        if (w.end > start && w.start < end) {
          const token = String(w.w ?? "").trim();
          if (!token) continue;
          const ws = Math.max(0, w.start - start);
          const we = Math.max(ws + 0.04, Math.min(clipDur, w.end - start));
          rawWords.push({ w: token, start: ws, end: we });
        }
      }
    }

    rawWords.sort((a, b) => a.start - b.start);

    // Conservative per-line limits to fit comfortably within 920px (1080 - 80*2)
    const maxLineChars =
      size >= 88 ? 13 : size >= 74 ? 15 : size <= 54 ? 24 : 19;
    const maxWords =
      size >= 88 ? 3 : size >= 74 ? 4 : size <= 54 ? 5 : 4;
    const maxTotalChars = maxLineChars * 2;

    const chunks: TranscriptWord[][] = [];
    let cur: TranscriptWord[] = [];
    for (let i = 0; i < rawWords.length; i++) {
      const w = rawWords[i];
      if (cur.length > 0) {
        const candidateTexts = [...cur, w].map((x) => cleanWord(x.w, upper));
        const totalChars = candidateTexts.join(" ").length;
        const worstLineLen = twoLineMaxLen(candidateTexts, maxLineChars);
        if (
          cur.length >= maxWords ||
          totalChars > maxTotalChars ||
          (candidateTexts.length >= 2 && worstLineLen > maxLineChars)
        ) {
          chunks.push(cur);
          cur = [];
        }
      }

      cur.push(w);
      const nxt = i + 1 < rawWords.length ? rawWords[i + 1] : null;
      const gap = nxt ? nxt.start - w.end : 9;
      if (gap > 0.6 || TERMINAL.test(w.w)) {
        chunks.push(cur);
        cur = [];
      }
    }
    if (cur.length > 0) chunks.push(cur);

    interface CapEvent {
      rawStart: number;
      rawEnd: number;
      sameChunkAsNext: boolean;
      text: string;
      startCs: number;
      endCs: number;
    }

    const events: CapEvent[] = [];
    for (let ci = 0; ci < chunks.length; ci++) {
      const ch = chunks[ci];
      const displayWords = ch.map((x) => cleanWord(x.w, upper));
      const splitAt = pickTwoLineSplit(displayWords, maxLineChars);

      for (let k = 0; k < ch.length; k++) {
        const w = ch[k];
        // Avoid \fscx/\fscy and \r so word widths and line breaks remain unchanged
        const styledWords = displayWords.map((txt, m) =>
          m === k ? `{\\c${highlight}}${txt}{\\c&H00FFFFFF&}` : txt
        );
        const formattedText =
          splitAt !== null
            ? `${styledWords.slice(0, splitAt).join(" ")}\\N${styledWords.slice(splitAt).join(" ")}`
            : styledWords.join(" ");

        events.push({
          rawStart: w.start,
          rawEnd: w.end,
          sameChunkAsNext: k + 1 < ch.length,
          text: formattedText,
          startCs: 0,
          endCs: 0,
        });
      }
    }

    // Ensure a strictly increasing, non-overlapping timeline in hundredths of a second
    for (let i = 0; i < events.length; i++) {
      const desired = Math.max(0, Math.round(events[i].rawStart * 100));
      events[i].startCs = i === 0 ? desired : Math.max(events[i - 1].startCs + 2, desired);
    }
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (ev.startCs >= clipEndCs) break;
      const desiredEnd = Math.min(clipEndCs, Math.max(ev.startCs + 4, Math.round((ev.rawEnd + 0.05) * 100)));
      if (i + 1 < events.length) {
        const nextStart = events[i + 1].startCs;
        ev.endCs = ev.sameChunkAsNext
          ? Math.min(clipEndCs, nextStart)
          : Math.min(clipEndCs, nextStart, desiredEnd);
      } else {
        ev.endCs = desiredEnd;
      }
      if (ev.endCs <= ev.startCs) continue;
      const ranges = options.captionPosition === "auto" ? centeredRanges : [];
      const cuts = [ev.startCs, ...ranges.flat().filter(t => t > ev.startCs && t < ev.endCs), ev.endCs];
      for (let n = 1; n < cuts.length; n++) {
        const start = cuts[n - 1];
        const center = options.captionPosition === "center" || ranges.some(([a, b]) => a <= start && start < b);
        lines.push(`Dialogue: 0,${tsCs(start)},${tsCs(cuts[n])},Cap,,0,0,0,,${center ? "{\\an5\\pos(540,960)}" : ""}${ev.text}`);
      }
    }
  }

  let titleFontSize = 72;
  let titleOutline = 5;

  if (options.showTitle && options.titleText?.trim()) {
    const rawTitle = upper ? options.titleText.toUpperCase() : options.titleText;
    const layout = fitTitleLayout(rawTitle, TITLE_MAX_WIDTH);
    const titleLines = layout.lines;
    titleFontSize = layout.fontSize;
    titleOutline = Math.max(4, Math.round(titleFontSize * 0.08));

    if (titleLines.length > 0) {
      const pos = options.titlePosition ?? "top";
      const durMode = options.titleDuration ?? "always";
      const bgMode = options.titleBackground ?? "none";

      // Actual line height in libass (DejaVu Sans Bold ~1.05x FontSize per line)
      const lineH = Math.round(titleFontSize * 1.06);
      const textH = titleLines.length * lineH;
      const padY = Math.round(titleFontSize * 0.42);
      const barH = textH + padY * 2;
      const minCenterTop = Math.round(barH / 2) + 84;
      const maxCenterBottom = H - Math.round(barH / 2) - 140;
      const centerY =
        pos === "center"
          ? Math.round(H / 2)
          : pos === "bottom"
            ? Math.min(maxCenterBottom, 1600)
            : Math.max(minCenterTop, 220);

      // \an5 centers the block in the em box; letters without descenders sit slightly above the optical center
      const lastLine = titleLines[titleLines.length - 1] ?? "";
      const hasDescenders = !upper && /[gjpqyç]/.test(lastLine);
      const opticalY = centerY + (hasDescenders ? 0 : Math.round(titleFontSize * 0.07));
      const posTag = `{\\an5\\pos(540,${opticalY})}`;
      const endCs = durMode === "start" ? Math.min(clipEndCs, 400) : clipEndCs;
      const fadTag = durMode === "start" ? "{\\fad(150,350)}" : "{\\fad(150,0)}";

      let textOverrideTag = "";
      if (bgMode !== "none") {
        // Full-width horizontal band (x = 0..1080), symmetric around centerY
        const y1 = Math.max(0, Math.round(centerY - barH / 2));
        const y2 = Math.min(H, Math.round(centerY + barH / 2));
        const bgTag =
          bgMode === "accent"
            ? `\\1c${highlight}\\1a&H12&`
            : "\\1c&H100E0E&\\1a&H30&";
        lines.push(
          `Dialogue: 1,0:00:00.00,${tsCs(endCs)},TitleBg,,0,0,0,,{\\an7\\pos(0,0)\\bord0\\shad0${bgTag}\\p1}${fadTag}m 0 ${y1} l ${W} ${y1} ${W} ${y2} 0 ${y2}{\\p0}`
        );
        if (bgMode === "accent") {
          textOverrideTag = "{\\1c&H0E0B0B&\\3c&H0E0B0B&\\bord0\\shad0}";
        } else {
          textOverrideTag = "{\\bord3\\shad0}";
        }
      }

      lines.push(
        `Dialogue: 2,0:00:00.00,${tsCs(endCs)},Title,,0,0,0,,${posTag}${textOverrideTag}${fadTag}${titleLines.join("\\N")}`
      );
    }
  }

  const cleanCredits = options.showCredits ? cleanAssText(options.creditsText || "").slice(0, 80) : "";
  if (cleanCredits) {
    lines.push(
      `Dialogue: 1,0:00:00.00,${tsCs(clipEndCs)},Credits,,0,0,0,,{\\an2\\pos(540,${H - 44})}${cleanCredits}`
    );
  }

  // WrapStyle: 2 disables automatic line breaks in libass; only use our deterministic \N breaks
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,${font},${size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,6,2,2,80,80,${marginV},1
Style: Title,${font},${titleFontSize},${highlight},${highlight},&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,${titleOutline},2,5,40,40,0,1
Style: TitleBg,${font},48,&H00000000,&H00000000,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: Credits,${font},26,&H55FFFFFF,&H55FFFFFF,&H70000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,60,60,44,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  return header + lines.join("\n") + "\n";
}

function framingFilter(
  input: string, output: string, mode: "fill" | "blur", cropX: number, suffix: string, automatic = false
): string {
  if (mode === "blur") {
    const foreground = automatic
      ? `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2`
      : `scale=${W}:-2`;
    return `${input}split[${output}a][${output}b];[${output}a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=10:2,scale=${W}:${H}:flags=bilinear[${output}bg];[${output}b]${foreground}[${output}fg];[${output}bg][${output}fg]overlay=(W-w)/2:(H-h)/2${suffix}[${output}]`;
  }
  if (automatic) {
    return `${input}crop='min(iw,ih*9/16)':'min(ih,iw*16/9)':(iw-ow)*${cropX}:(ih-oh)/2,scale=${W}:${H}${suffix}[${output}]`;
  }
  return `${input}scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}:(iw-${W})*${cropX}:(ih-${H})/2${suffix}[${output}]`;
}

function layoutFilter(layout: LayoutSegment[], subFilter: string): string {
  const fps = 30;
  const segments = layout.map((segment) => ({
    ...segment,
    startFrame: Math.ceil(segment.from * fps),
    endFrame: Math.ceil(segment.to * fps),
  })).filter((segment) => segment.endFrame > segment.startFrame);
  const inputs = segments.map((_, index) => `[source${index}]`).join("");
  const branches = segments.map((segment, index) => {
    const cropX = segment.mode === "fill" ? segment.crop_x : 0.5;
    const trim = `[source${index}]trim=start_frame=${segment.startFrame}:end_frame=${segment.endFrame},setpts=PTS-STARTPTS[part${index}]`;
    return trim + ";" + framingFilter(
      `[part${index}]`, `framed${index}`, segment.mode, cropX, ",setsar=1,format=yuv420p", true
    );
  });
  const outputs = segments.map((_, index) => `[framed${index}]`).join("");
  // A common frame grid keeps the concat timestamp aligned with the uncut audio.
  return `[0:v]fps=${fps}:start_time=0,split=${segments.length}${inputs};${branches.join(";")};${outputs}concat=n=${segments.length}:v=1:a=0,settb=1/${fps},setpts=N${subFilter}[v]`;
}

export async function renderClip(params: {
  videoPath: string;
  reframedVideoPath?: string;
  transcript: Transcript;
  start: number;
  end: number;
  outPath: string;
  mode?: "fill" | "blur";
  cropX?: number;
  layout?: LayoutSegment[];
  captions?: boolean;
  captionStyle?: "yellow" | "white" | "violet";
  captionPosition?: "auto" | "center" | "bottom";
  splitRanges?: number[][];
  captionSize?: "sm" | "md" | "lg" | "xl";
  upper?: boolean;
  title?: string;
  showTitle?: boolean;
  titlePosition?: "top" | "center" | "bottom";
  titleDuration?: "always" | "start";
  titleBackground?: "none" | "dark" | "accent";
  showCredits?: boolean;
  creditsText?: string;
  maxSeconds?: number | null;
  signal?: AbortSignal;
  onProgress?: (pct: number) => void;
}): Promise<{ duration: number; size: number }> {
  if (params.signal?.aborted) {
    const err = new Error("render aborted");
    err.name = "AbortError";
    throw err;
  }
  const dur = params.end - params.start;
  if (dur <= 0) throw new Error("end must be greater than start");
  if (params.maxSeconds && params.maxSeconds > 0 && dur > params.maxSeconds) {
    throw new Error(
      `clip is ${dur.toFixed(1)}s long and the configured limit is ${params.maxSeconds.toFixed(0)}s`
    );
  }

  const workDir = path.dirname(params.outPath);
  fs.mkdirSync(workDir, { recursive: true });

  const assName = `${path.parse(params.outPath).name}.ass`;
  const assPath = path.join(workDir, assName);
  const wantCaptions = params.captions ?? true;
  const wantTitle = Boolean(params.showTitle && params.title?.trim());
  const wantCredits = Boolean(params.showCredits && params.creditsText?.trim());
  let useAss = false;

  if (wantCaptions || wantTitle || wantCredits) {
    const assText = buildAss(params.transcript, params.start, params.end, {
      upper: params.upper ?? true,
      captions: wantCaptions,
      captionStyle: params.captionStyle ?? "yellow",
      captionPosition: params.captionPosition,
      splitRanges: params.splitRanges,
      captionSize: params.captionSize ?? "md",
      titleText: params.title,
      showTitle: wantTitle,
      titlePosition: params.titlePosition ?? "top",
      titleDuration: params.titleDuration ?? "always",
      titleBackground: params.titleBackground ?? "none",
      showCredits: wantCredits,
      creditsText: params.creditsText,
    });
    if (assText.includes("Dialogue:")) {
      fs.writeFileSync(assPath, assText, "utf-8");
      useAss = true;
    }
  }

  const subFilter = useAss ? `,ass=${assName}` : "";
  const cx = Math.min(Math.max(params.cropX ?? 0.5, 0.0), 1.0);
  const mode = params.mode ?? "fill";

  // Never generate a fake render: fail with a clear error if the original video is missing.
  if (!params.videoPath || !fs.existsSync(params.videoPath)) {
    throw new Error("original video is not available on the server; import the video again");
  }

  const layout = params.layout;
  const single = layout?.[0];
  const vf = params.reframedVideoPath
    ? `[1:v]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,tpad=stop_mode=clone:stop_duration=0.25${subFilter},format=yuv420p[v]`
    : layout && layout.length > 1
      ? layoutFilter(layout, subFilter)
    : framingFilter("[0:v]", "v", single?.mode ?? mode,
        single?.mode === "fill" ? single.crop_x : cx,
        `${single ? ",setsar=1" : ""}${subFilter},format=yuv420p`, Boolean(single));

  try {
    await new Promise<void>((resolve, reject) => {
      if (params.signal?.aborted) {
        const abortErr = new Error("render aborted");
        abortErr.name = "AbortError";
        reject(abortErr);
        return;
      }
      const child = spawn(
        "ffmpeg",
        [
          "-y",
          "-v",
          "error",
          "-nostats",
          "-progress",
          "pipe:1",
          "-ss",
          params.start.toFixed(3),
          "-t",
          dur.toFixed(3),
          ...LOCAL_MEDIA_INPUT,
          "-i",
          params.videoPath,
          ...(params.reframedVideoPath ? [...LOCAL_MEDIA_INPUT, "-i", params.reframedVideoPath, "-t", dur.toFixed(3)] : []),
          ...(layout && layout.length > 1 ? ["-filter_complex_threads", "2"] : []),
          "-filter_complex",
          vf,
          "-map",
          "[v]",
          "-map",
          "0:a:0?",
          "-af",
          "loudnorm=I=-14:TP=-1.5:LRA=11",
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "21",
          "-c:a",
          "aac",
          "-b:a",
          "160k",
          "-movflags",
          "+faststart",
          params.outPath,
        ],
        { cwd: workDir }
      );
      let stderr = "";
      let stdoutBuf = "";
      let lastPct = -1;
      let aborted = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => {
        aborted = true;
        try {
          child.kill("SIGTERM");
        } catch {}
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
        }, 1200);
      };
      params.signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => {
        if (killTimer) clearTimeout(killTimer);
        params.signal?.removeEventListener("abort", onAbort);
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (!params.onProgress || aborted) return;
        stdoutBuf += chunk.toString("utf-8");
        let nl = stdoutBuf.indexOf("\n");
        while (nl >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (line.startsWith("out_time_us=")) {
            const us = Number(line.slice(12));
            if (Number.isFinite(us) && us >= 0) {
              const pct = Math.max(0, Math.min(99, Math.round((us / 1_000_000 / Math.max(dur, 0.1)) * 100)));
              if (pct > lastPct) {
                lastPct = pct;
                params.onProgress(pct);
              }
            }
          } else if (line === "progress=end" && lastPct < 100) {
            lastPct = 100;
            params.onProgress(100);
          }
          nl = stdoutBuf.indexOf("\n");
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf-8");
        if (stderr.length > 65536) stderr = stderr.slice(-32768);
      });
      child.on("error", (e) => {
        cleanup();
        if (aborted) {
          const abortErr = new Error("render aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
          return;
        }
        reject(e);
      });
      child.on("close", (code) => {
        cleanup();
        if (aborted) {
          const abortErr = new Error("render aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
          return;
        }
        if (code === 0) resolve();
        else {
          const errObj = new Error(`ffmpeg exited with code ${code}`) as Error & { stderr?: string };
          errObj.stderr = stderr;
          reject(errObj);
        }
      });
    });
  } catch (err) {
    fs.rmSync(params.outPath, { force: true });
    if (useAss) fs.rmSync(assPath, { force: true });
    if (err instanceof Error && err.name === "AbortError") {
      throw err;
    }
    const reason = lastLine((err as { stderr?: string }).stderr || "") || (err as Error).message.slice(0, 200);
    throw new Error(`ffmpeg failed: ${reason}`);
  }

  const stat = fs.statSync(params.outPath);
  return { duration: dur, size: stat.size };
}
