import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MAX_REEL_SECONDS } from "./config.js";
import { lastLine } from "./log.js";
import type { Transcript, TranscriptWord } from "./store.js";

const execFileAsync = promisify(execFile);

const W = 1080;
const H = 1920;
const TERMINAL = /[.!?…]$/;

export const CAPTION_SIZES: Record<"sm" | "md" | "lg", number> = {
  sm: 50,
  md: 64,
  lg: 78,
};

function resolveCaptionFontSize(captionSize?: string | number, fallback = 64): number {
  if (typeof captionSize === "number" && Number.isFinite(captionSize)) {
    return Math.round(Math.max(36, Math.min(96, captionSize)));
  }
  if (captionSize === "sm" || captionSize === "md" || captionSize === "lg") {
    return CAPTION_SIZES[captionSize];
  }
  return fallback;
}

const STYLE_COLORS: Record<string, string> = {
  yellow: "&H0000E5FF&",
  white: "&H00FFFFFF&",
  violet: "&H00FF9E9C&",
};

function ts(t: number): string {
  const safe = Math.max(0.0, t);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return `${h}:${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`;
}

function cleanWord(w: string, upper: boolean): string {
  const cleaned = w.replace(/[{}\\]/g, "");
  return upper ? cleaned.toUpperCase() : cleaned;
}

export function buildAss(
  transcript: Transcript,
  start: number,
  end: number,
  options: {
    upper?: boolean;
    captionStyle?: "yellow" | "white" | "violet";
    captionSize?: "sm" | "md" | "lg";
    font?: string;
    size?: number;
    marginV?: number;
  } = {}
): string {
  const upper = options.upper ?? true;
  const font = options.font ?? "DejaVu Sans";
  const size = options.size ?? resolveCaptionFontSize(options.captionSize, CAPTION_SIZES.md);
  const marginV = options.marginV ?? 460;
  const highlight = STYLE_COLORS[options.captionStyle ?? "yellow"] ?? STYLE_COLORS.yellow;

  const words: TranscriptWord[] = [];
  for (const seg of transcript.segments ?? []) {
    for (const w of seg.words ?? []) {
      if (w.end > start && w.start < end) {
        words.push(w);
      }
    }
  }

  const maxWords = size >= 74 ? 3 : 4;
  const maxChars = size >= 74 ? 18 : size <= 54 ? 28 : 22;
  const chunks: TranscriptWord[][] = [];
  let cur: TranscriptWord[] = [];
  let curChars = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    cur.push(w);
    curChars += w.w.length + (cur.length > 1 ? 1 : 0);
    const nxt = i + 1 < words.length ? words[i + 1] : null;
    const gap = nxt ? nxt.start - w.end : 9;
    if (cur.length >= maxWords || curChars >= maxChars || gap > 0.6 || TERMINAL.test(w.w)) {
      chunks.push(cur);
      cur = [];
      curChars = 0;
    }
  }
  if (cur.length > 0) chunks.push(cur);

  // WrapStyle: 0 habilita quebra automática inteligente respeitando MarginL/MarginR
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,${font},${size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,6,2,2,88,88,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const lines: string[] = [];
  for (let ci = 0; ci < chunks.length; ci++) {
    const ch = chunks[ci];
    for (let k = 0; k < ch.length; k++) {
      const w = ch[k];
      const s = w.start - start;
      let e = k + 1 < ch.length ? ch[k + 1].start - start : w.end - start + 0.05;
      if (k + 1 === ch.length && ci + 1 < chunks.length) {
        e = Math.min(e, chunks[ci + 1][0].start - start);
      }
      if (e - s > 0.8 && k + 1 < ch.length) {
        e = w.end - start + 0.1;
      }
      if (e <= s) e = s + 0.15;
      const parts = ch.map((x, m) => {
        const txt = cleanWord(x.w, upper);
        if (m === k) {
          return `{\\c${highlight}\\fscx105\\fscy105}${txt}{\\r}`;
        }
        return txt;
      });
      lines.push(`Dialogue: 0,${ts(s)},${ts(e)},Cap,,0,0,0,,${parts.join(" ")}`);
    }
  }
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
  captionSize?: "sm" | "md" | "lg";
  upper?: boolean;
  maxSeconds?: number | null;
}): Promise<{ duration: number; size: number }> {
  const dur = params.end - params.start;
  if (dur <= 0) throw new Error("fim precisa ser maior que o início");
  const maxSeconds = params.maxSeconds ?? MAX_REEL_SECONDS;
  if (maxSeconds && dur > maxSeconds) {
    throw new Error(
      `o corte tem ${dur.toFixed(1)}s e o limite é ${maxSeconds.toFixed(0)}s (Reels do Instagram/Facebook)`
    );
  }

  const workDir = path.dirname(params.outPath);
  fs.mkdirSync(workDir, { recursive: true });

  const assName = `${path.parse(params.outPath).name}.ass`;
  const assPath = path.join(workDir, assName);
  let useCaptions = params.captions ?? true;

  if (useCaptions) {
    const assText = buildAss(params.transcript, params.start, params.end, {
      upper: params.upper ?? true,
      captionStyle: params.captionStyle ?? "yellow",
      captionSize: params.captionSize ?? "md",
    });
    if (assText.includes("Dialogue:")) {
      fs.writeFileSync(assPath, assText, "utf-8");
    } else {
      useCaptions = false;
    }
  }

  const subFilter = useCaptions ? `,ass=${assName}` : "";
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
