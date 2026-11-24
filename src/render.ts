import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lastLine } from "./log.js";
import type { Transcript, TranscriptWord } from "./store.js";

const execFileAsync = promisify(execFile);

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

function wrapTitleLines(rawTitle: string, maxCharsPerLine = 24, maxLines = 3): string[] {
  const clean = cleanAssText(rawTitle);
  if (!clean) return [];
  const words = clean.split(" ").filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const cand = cur ? `${cur} ${w}` : w;
    if (cand.length <= maxCharsPerLine || !cur) {
      cur = cand;
    } else {
      lines.push(cur);
      if (lines.length >= maxLines) {
        cur = "";
        break;
      }
      cur = w;
    }
  }
  if (cur && lines.length < maxLines) {
    lines.push(cur);
  } else if (cur && lines.length === maxLines) {
    const last = lines[maxLines - 1];
    lines[maxLines - 1] = last.length > maxCharsPerLine - 1 ? `${last.slice(0, maxCharsPerLine - 1)}…` : `${last}…`;
  }
  return lines;
}

/**
 * Escolhe um único ponto de quebra em 2 linhas equilibradas para todo o bloco,
 * evitando que a frase salte entre 1 e 2 linhas durante a animação palavra a palavra.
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
    captionSize?: "sm" | "md" | "lg" | "xl";
    font?: string;
    size?: number;
    marginV?: number;
    titleText?: string;
    showTitle?: boolean;
    titlePosition?: "top" | "center" | "bottom";
    titleDuration?: "always" | "start";
    titleBackground?: "none" | "dark" | "accent";
  } = {}
): string {
  const clipDur = Math.max(0.1, end - start);
  const clipEndCs = Math.max(10, Math.round(clipDur * 100));
  const upper = options.upper ?? true;
  const captionsEnabled = options.captions ?? true;
  const font = options.font ?? "DejaVu Sans";
  const size = options.size ?? resolveCaptionFontSize(options.captionSize, CAPTION_SIZES.md);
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

    // Limites conservadores por linha para caber folgado dentro de 920px (1080 - 80*2)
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
        // Sem \fscx/\fscy nem \r para não alterar a largura das palavras nem re-quebrar linhas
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

    // Garante linha do tempo estritamente crescente e sem sobreposição em centésimos de segundo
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
      lines.push(`Dialogue: 0,${tsCs(ev.startCs)},${tsCs(ev.endCs)},Cap,,0,0,0,,${ev.text}`);
    }
  }

  const titleFontSize = Math.round(
    size >= 88 ? 64 : size >= 74 ? 56 : size <= 54 ? 42 : 48
  );

  if (options.showTitle && options.titleText?.trim()) {
    const titleMaxChars = titleFontSize >= 60 ? 18 : titleFontSize >= 54 ? 21 : 24;
    const rawTitle = upper ? options.titleText.toUpperCase() : options.titleText;
    const titleLines = wrapTitleLines(rawTitle, titleMaxChars, 3);
    if (titleLines.length > 0) {
      const pos = options.titlePosition ?? "top";
      const durMode = options.titleDuration ?? "always";
      const bgMode = options.titleBackground ?? "none";
      const posTag =
        pos === "center"
          ? "{\\an5\\pos(540,960)}"
          : pos === "bottom"
            ? "{\\an2\\pos(540,1680)}"
            : "{\\an8\\pos(540,190)}";
      const endCs = durMode === "start" ? Math.min(clipEndCs, 400) : clipEndCs;
      const fadTag = durMode === "start" ? "{\\fad(150,350)}" : "{\\fad(150,0)}";

      let textOverrideTag = "";
      if (bgMode !== "none") {
        // Faixa horizontal de ponta a ponta (x = 0..1080) desenhada via ASS vector drawing
        const lineH = Math.round(titleFontSize * 1.18);
        const textH = titleLines.length * lineH;
        const padY = Math.round(titleFontSize * 0.38);
        const barH = textH + padY * 2;
        const y1 =
          pos === "center"
            ? Math.round(960 - barH / 2)
            : pos === "bottom"
              ? Math.max(0, 1680 - textH - padY)
              : Math.max(0, 190 - padY);
        const y2 =
          pos === "center"
            ? Math.round(960 + barH / 2)
            : pos === "bottom"
              ? Math.min(H, 1680 + padY)
              : Math.min(H, 190 + textH + padY);
        const bgTag =
          bgMode === "accent"
            ? `\\1c${highlight}\\1a&H12&`
            : "\\1c&H100E0E&\\1a&H30&";
        lines.push(
          `Dialogue: 1,0:00:00.00,${tsCs(endCs)},TitleBg,,0,0,0,,{\\an7\\pos(0,0)\\bord0\\shad0${bgTag}\\p1}${fadTag}m 0 ${y1} l ${W} ${y1} ${W} ${y2} 0 ${y2}{\\p0}`
        );
        if (bgMode === "accent") {
          textOverrideTag = "{\\1c&H0E0B0B&\\3c&H0E0B0B&\\bord0\\shad0}";
        }
      }

      lines.push(
        `Dialogue: 2,0:00:00.00,${tsCs(endCs)},Title,,0,0,0,,${posTag}${textOverrideTag}${fadTag}${titleLines.join("\\N")}`
      );
    }
  }

  // WrapStyle: 2 desativa quebra automática surpresa no libass — usa apenas nossos \N determinísticos
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,${font},${size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,6,2,2,80,80,${marginV},1
Style: Title,${font},${titleFontSize},${highlight},${highlight},&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,6,2,8,72,72,180,1
Style: TitleBg,${font},48,&H00000000,&H00000000,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  return header + lines.join("\n") + "\n";
}

export async function renderClip(params: {
  videoPath: string;
  transcript: Transcript;
  start: number;
  end: number;
  outPath: string;
  mode?: "fill" | "blur";
  cropX?: number;
  captions?: boolean;
  captionStyle?: "yellow" | "white" | "violet";
  captionSize?: "sm" | "md" | "lg" | "xl";
  upper?: boolean;
  title?: string;
  showTitle?: boolean;
  titlePosition?: "top" | "center" | "bottom";
  titleDuration?: "always" | "start";
  titleBackground?: "none" | "dark" | "accent";
  maxSeconds?: number | null;
}): Promise<{ duration: number; size: number }> {
  const dur = params.end - params.start;
  if (dur <= 0) throw new Error("fim precisa ser maior que o início");
  if (params.maxSeconds && params.maxSeconds > 0 && dur > params.maxSeconds) {
    throw new Error(
      `o corte tem ${dur.toFixed(1)}s e o limite configurado é ${params.maxSeconds.toFixed(0)}s`
    );
  }

  const workDir = path.dirname(params.outPath);
  fs.mkdirSync(workDir, { recursive: true });

  const assName = `${path.parse(params.outPath).name}.ass`;
  const assPath = path.join(workDir, assName);
  const wantCaptions = params.captions ?? true;
  const wantTitle = Boolean(params.showTitle && params.title?.trim());
  let useAss = false;

  if (wantCaptions || wantTitle) {
    const assText = buildAss(params.transcript, params.start, params.end, {
      upper: params.upper ?? true,
      captions: wantCaptions,
      captionStyle: params.captionStyle ?? "yellow",
      captionSize: params.captionSize ?? "md",
      titleText: params.title,
      showTitle: wantTitle,
      titlePosition: params.titlePosition ?? "top",
      titleDuration: params.titleDuration ?? "always",
      titleBackground: params.titleBackground ?? "none",
    });
    if (assText.includes("Dialogue:")) {
      fs.writeFileSync(assPath, assText, "utf-8");
      useAss = true;
    }
  }

  const subFilter = useAss ? `,ass=${assName}` : "";
  const cx = Math.min(Math.max(params.cropX ?? 0.5, 0.0), 1.0);
  const mode = params.mode ?? "fill";

  // Nunca gera "render de mentira": sem o vídeo original, falha com erro claro.
  if (!params.videoPath || !fs.existsSync(params.videoPath)) {
    throw new Error("vídeo original não disponível no servidor; importe o vídeo novamente");
  }

  const vf =
    mode === "blur"
      ? `[0:v]split[a][b];[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=10:2,scale=${W}:${H}:flags=bilinear[bg];[b]scale=${W}:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2${subFilter},format=yuv420p[v]`
      : `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}:(iw-${W})*${cx}:(ih-${H})/2${subFilter},format=yuv420p[v]`;

  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-ss",
        params.start.toFixed(3),
        "-t",
        dur.toFixed(3),
        "-i",
        params.videoPath,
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
      { cwd: workDir, maxBuffer: 10 * 1024 * 1024 }
    );
  } catch (err) {
    const reason = lastLine((err as { stderr?: string }).stderr || "") || (err as Error).message.slice(0, 200);
    throw new Error(`ffmpeg falhou: ${reason}`);
  }

  const stat = fs.statSync(params.outPath);
  return { duration: dur, size: stat.size };
}
