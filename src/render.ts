import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MAX_REEL_SECONDS } from "./config.js";
import type { Transcript, TranscriptWord } from "./store.js";

const execFileAsync = promisify(execFile);

const W = 1080;
const H = 1920;
const TERMINAL = /[.!?…]$/;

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
    font?: string;
    size?: number;
    marginV?: number;
  } = {}
): string {
  const upper = options.upper ?? true;
  const font = options.font ?? "DejaVu Sans";
  const size = options.size ?? 74;
  const marginV = options.marginV ?? 480;
  const highlight = STYLE_COLORS[options.captionStyle ?? "yellow"] ?? STYLE_COLORS.yellow;

  const words: TranscriptWord[] = [];
  for (const seg of transcript.segments ?? []) {
    for (const w of seg.words ?? []) {
      if (w.end > start && w.start < end) {
        words.push(w);
      }
    }
  }

  const chunks: TranscriptWord[][] = [];
  let cur: TranscriptWord[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    cur.push(w);
    const nxt = i + 1 < words.length ? words[i + 1] : null;
    const gap = nxt ? nxt.start - w.end : 9;
    if (cur.length >= 4 || gap > 0.6 || TERMINAL.test(w.w)) {
      chunks.push(cur);
      cur = [];
    }
  }
  if (cur.length > 0) chunks.push(cur);

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,${font},${size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,7,2,2,70,70,${marginV},1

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
          return `{\\c${highlight}\\fscx108\\fscy108}${txt}{\\r}`;
        }
        return txt;
      });
      lines.push(`Dialogue: 0,${ts(s)},${ts(e)},Cap,,0,0,0,,${parts.join(" ")}`);
    }
  }
  return header + lines.join("\n") + "\n";
}

export async function renderClip(params: {
  videoPath: string | null;
  thumbnailPath: string | null;
  transcript: Transcript;
  start: number;
  end: number;
  outPath: string;
  mode?: "fill" | "blur";
  cropX?: number;
  captions?: boolean;
  captionStyle?: "yellow" | "white" | "violet";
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

  if (params.videoPath && fs.existsSync(params.videoPath)) {
    const vf =
      mode === "blur"
        ? `[0:v]split[a][b];[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=10:2,scale=${W}:${H}:flags=bilinear[bg];[b]scale=${W}:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2${subFilter},format=yuv420p[v]`
        : `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}:(iw-${W})*${cx}:(ih-${H})/2${subFilter},format=yuv420p[v]`;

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
  } else if (params.thumbnailPath && fs.existsSync(params.thumbnailPath)) {
    const vf =
      `[0:v]split[a][b];[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=10:2,scale=${W}:${H}:flags=bilinear[bg];` +
      `[b]scale=${W}:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2${subFilter},format=yuv420p[v]`;

    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-loop",
        "1",
        "-i",
        params.thumbnailPath,
        "-f",
        "lavfi",
        "-i",
        "anullsrc=channel_layout=stereo:sample_rate=44100",
        "-t",
        Math.min(dur, 30).toFixed(3),
        "-filter_complex",
        vf,
        "-map",
        "[v]",
        "-map",
        "1:a",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-tune",
        "stillimage",
        "-crf",
        "24",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-shortest",
        "-movflags",
        "+faststart",
        params.outPath,
      ],
      { cwd: workDir, maxBuffer: 10 * 1024 * 1024 }
    );
  } else {
    const vf = `color=c=#111118:s=${W}x${H}:d=${Math.min(dur, 15).toFixed(2)}${subFilter ? subFilter.slice(1) ? `,${subFilter.slice(1)}` : "" : ""},format=yuv420p`;
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=c=#111118:s=${W}x${H}:r=24`,
        "-f",
        "lavfi",
        "-i",
        "anullsrc=channel_layout=stereo:sample_rate=44100",
        "-t",
        Math.min(dur, 15).toFixed(3),
        "-vf",
        `${useCaptions ? `ass=${assName},` : ""}format=yuv420p`,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-c:a",
        "aac",
        "-shortest",
        "-movflags",
        "+faststart",
        params.outPath,
      ],
      { cwd: workDir, maxBuffer: 10 * 1024 * 1024 }
    );
  }

  const stat = fs.statSync(params.outPath);
  return { duration: dur, size: stat.size };
}
