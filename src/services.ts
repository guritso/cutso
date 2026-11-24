import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAiConfigured, resolveAiConfig, selectClipsWithAI } from "./ai.js";
import { publicRenderUrl } from "./auth.js";
import { RENDERS_DIR, VIDEOS_DIR, ensureDirs } from "./config.js";
import { getUserCookiesFilePath, getYouTubeCookieHeader } from "./cookies.js";
import { lastLine, log } from "./log.js";
import { assertSafeExternalUrl } from "./net.js";
import { getProvider } from "./providers.js";
import { renderClip } from "./render.js";
import { selectClips, type SelectedClip } from "./select.js";
import { hasWhisper, isTranscriptionSkippedError, transcribeWithWhisper } from "./transcribe.js";
import {
  db,
  newId,
  now,
  saveStore,
  type AnalysisOptions,
  type Clip,
  type ClipRenderOptions,
  type Job,
  type JobLogEntry,
  type Transcript,
  type TranscriptSegment,
  type TranscriptWord,
  type Video,
} from "./store.js";

const execFileAsync = promisify(execFile);

export { assertSafeExternalUrl };

export interface MediaProbe {
  title: string;
  author: string;
  duration: number;
  duration_detected: boolean;
  resolution: string | null;
  thumbnail_url: string | null;
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

function extractYouTubeId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.includes("youtu.be")) {
      return u.pathname.split("/").filter(Boolean)[0] || null;
    }
    if (u.hostname.includes("youtube.com")) {
      if (u.searchParams.get("v")) return u.searchParams.get("v");
      const parts = u.pathname.split("/").filter(Boolean);
      if (parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") {
        return parts[1] || null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function parseIsoDuration(iso: string): number {
  const m = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  if (!m) return 0;
  const h = Number(m[1] || 0);
  const min = Number(m[2] || 0);
  const s = Number(m[3] || 0);
  return Math.round(h * 3600 + min * 60 + s);
}

function extractDurationFromWatchHtml(html: string): number {
  const lenQuoted = html.match(/"lengthSeconds"\s*:\s*"(\d+)"/);
  if (lenQuoted && Number(lenQuoted[1]) > 0) return Number(lenQuoted[1]);

  const lenNum = html.match(/"lengthSeconds"\s*:\s*(\d+)/);
  if (lenNum && Number(lenNum[1]) > 0) return Number(lenNum[1]);

  const approxMs = html.match(/"approxDurationMs"\s*:\s*"(\d+)"/);
  if (approxMs && Number(approxMs[1]) >= 1000) return Math.round(Number(approxMs[1]) / 1000);

  const metaDur = html.match(/itemprop="duration"\s+content="(PT[^"]+)"/i);
  if (metaDur) {
    const parsed = parseIsoDuration(metaDur[1]);
    if (parsed > 0) return parsed;
  }

  return 0;
}

async function fetchYouTubeWatchHtml(ytId: string, userId?: number): Promise<string | null> {
  const cookieHeader = getYouTubeCookieHeader(userId);
  try {
    const pageRes = await fetch(`https://www.youtube.com/watch?v=${ytId}`, {
      headers: {
        "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
        Cookie: cookieHeader,
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      },
      signal: AbortSignal.timeout(9000),
    });
    if (!pageRes.ok) return null;
    return await pageRes.text();
  } catch {
    return null;
  }
}

async function fetchYouTubePlayerJson(
  ytId: string,
  userId?: number
): Promise<{
  duration: number;
  title?: string;
  author?: string;
  captionTracks?: Array<{ baseUrl?: string; languageCode?: string; kind?: string }>;
} | null> {
  const cookieHeader = getYouTubeCookieHeader(userId);
  try {
    const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieHeader,
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      },
      body: JSON.stringify({
        videoId: ytId,
        context: {
          client: {
            clientName: "WEB",
            clientVersion: "2.20241120.01.00",
            hl: "pt",
            gl: "BR",
          },
        },
      }),
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      videoDetails?: { lengthSeconds?: string; title?: string; author?: string };
      captions?: {
        playerCaptionsTracklistRenderer?: {
          captionTracks?: Array<{ baseUrl?: string; languageCode?: string; kind?: string }>;
        };
      };
    };
    const dur = Number(json?.videoDetails?.lengthSeconds || 0);
    return {
      duration: dur > 0 ? dur : 0,
      title: json?.videoDetails?.title,
      author: json?.videoDetails?.author,
      captionTracks: json?.captions?.playerCaptionsTracklistRenderer?.captionTracks,
    };
  } catch {
    return null;
  }
}

let ytDlpAvailableCache: boolean | null = null;

async function hasYtDlp(): Promise<boolean> {
  if (ytDlpAvailableCache !== null) return ytDlpAvailableCache;
  try {
    await execFileAsync("yt-dlp", ["--version"], { timeout: 3000 });
    ytDlpAvailableCache = true;
  } catch {
    ytDlpAvailableCache = false;
    log.error("yt-dlp", "yt-dlp não encontrado no PATH: downloads de links (YouTube etc.) vão falhar");
  }
  return ytDlpAvailableCache;
}

function buildYtDlpBaseArgs(
  userId?: number,
  opts: { quiet?: boolean; useCookies?: boolean; extractorArgs?: string } = {}
): string[] {
  const args = [
    "--no-playlist",
    "--js-runtimes",
    "node",
    "--remote-components",
    "ejs:github",
  ];
  if (opts.quiet) args.push("--no-warnings");
  if (opts.extractorArgs) args.push("--extractor-args", opts.extractorArgs);
  if (opts.useCookies !== false) {
    const cookiesPath = getUserCookiesFilePath(userId);
    if (cookiesPath) {
      args.push("--cookies", cookiesPath);
    }
  }
  return args;
}

async function probeWithYtDlp(url: string, userId?: number): Promise<MediaProbe | null> {
  if (!(await hasYtDlp())) return null;
  try {
    assertSafeExternalUrl(url);
    const args = [
      "--dump-single-json",
      "--no-download",
      ...buildYtDlpBaseArgs(userId, { quiet: true }),
      url,
    ];
    const { stdout } = await execFileAsync("yt-dlp", args, {
      timeout: 25000,
      maxBuffer: 10 * 1024 * 1024,
    });
    const info = JSON.parse(stdout) as {
      title?: string;
      uploader?: string;
      channel?: string;
      duration?: number;
      height?: number;
      thumbnail?: string;
    };
    const duration = Number(info.duration || 0);
    return {
      title: info.title || url,
      author: info.uploader || info.channel || "External link",
      duration: duration > 0 ? Math.round(duration) : 0,
      duration_detected: duration > 0,
      resolution: info.height ? `${info.height}p` : null,
      thumbnail_url: info.thumbnail || null,
    };
  } catch (err) {
    log.warn("yt-dlp", "falha ao ler metadados", lastLine((err as { stderr?: string }).stderr || "") || err);
    return null;
  }
}

export async function probeUrlMetadata(url: string, userId?: number): Promise<MediaProbe> {
  const parsed = assertSafeExternalUrl(url);
  const ytId = extractYouTubeId(url);
  let title = parsed.hostname + parsed.pathname;
  let author = "Link externo";
  let duration = 0;
  let duration_detected = false;
  let thumbnail_url: string | null = ytId
    ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`
    : null;
  let resolution: string | null = null;

  const isDirectVideoFile = /\.(mp4|mov|webm|mkv)(\?|$)/i.test(url);

  if (!isDirectVideoFile) {
    const ytDlpMeta = await probeWithYtDlp(url, userId);
    if (ytDlpMeta) {
      if (ytDlpMeta.title) title = ytDlpMeta.title;
      if (ytDlpMeta.author) author = ytDlpMeta.author;
      if (ytDlpMeta.duration_detected && ytDlpMeta.duration > 0) {
        duration = ytDlpMeta.duration;
        duration_detected = true;
      }
      if (ytDlpMeta.resolution) resolution = ytDlpMeta.resolution;
      if (ytDlpMeta.thumbnail_url) thumbnail_url = ytDlpMeta.thumbnail_url;
    }
  }

  if (ytId && !duration_detected) {
    try {
      const oe = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
        { signal: AbortSignal.timeout(6000) }
      );
      if (oe.ok) {
        const data = (await oe.json()) as {
          title?: string;
          author_name?: string;
          thumbnail_url?: string;
        };
        if (data.title && title === parsed.hostname + parsed.pathname) title = data.title;
        if (data.author_name && author === "Link externo") author = data.author_name;
        if (data.thumbnail_url && !thumbnail_url) thumbnail_url = data.thumbnail_url;
        if (!resolution) resolution = "1080p";
      }
    } catch {
      // ignore oembed failure
    }

    const html = await fetchYouTubeWatchHtml(ytId, userId);
    if (html) {
      const d = extractDurationFromWatchHtml(html);
      if (d > 0) {
        duration = d;
        duration_detected = true;
      }
      const titleMatch = html.match(/"title":"([^"]{2,180})","lengthSeconds"/);
      if (titleMatch && title === parsed.hostname + parsed.pathname) {
        try {
          title = JSON.parse(`"${titleMatch[1]}"`) as string;
        } catch {
          // ignore
        }
      }
    }

    if (!duration_detected) {
      const player = await fetchYouTubePlayerJson(ytId, userId);
      if (player && player.duration > 0) {
        duration = player.duration;
        duration_detected = true;
      }
      if (player?.title && title === parsed.hostname + parsed.pathname) {
        title = player.title;
      }
      if (player?.author && author === "Link externo") {
        author = player.author;
      }
    }
  } else if (isDirectVideoFile) {
    try {
      const info = await probeLocalMedia(url);
      if (info.duration > 0) {
        duration = Math.round(info.duration);
        duration_detected = true;
      }
      if (info.resolution) resolution = info.resolution;
    } catch {
      // ignore direct ffprobe failure
    }
  }

  if (!duration_detected || duration <= 0) {
    duration = 180;
  }

  return { title, author, duration, duration_detected, resolution, thumbnail_url };
}

async function fetchYouTubeTranscript(url: string, userId?: number): Promise<Transcript | null> {
  const ytId = extractYouTubeId(url);
  if (!ytId) return null;
  try {
    const html = await fetchYouTubeWatchHtml(ytId, userId);
    let duration = html ? extractDurationFromWatchHtml(html) : 0;
    let tracks: Array<{ baseUrl?: string; languageCode?: string; kind?: string }> = [];

    const capMatch = html?.match(/"captionTracks":(\[[^\]]+\])/);
    if (capMatch) {
      tracks = JSON.parse(capMatch[1]) as typeof tracks;
    }

    if (!tracks.length) {
      const player = await fetchYouTubePlayerJson(ytId, userId);
      if (player) {
        if (!duration && player.duration > 0) duration = player.duration;
        if (player.captionTracks?.length) tracks = player.captionTracks;
      }
    }
    if (!tracks.length) return null;

    const track =
      tracks.find((t) => t.languageCode?.startsWith("pt") && t.kind !== "asr") ||
      tracks.find((t) => t.languageCode?.startsWith("pt")) ||
      tracks.find((t) => t.languageCode?.startsWith("en")) ||
      tracks[0];

    if (!track?.baseUrl) return null;

    const capRes = await fetch(track.baseUrl, {
      headers: { Cookie: getYouTubeCookieHeader(userId) },
      signal: AbortSignal.timeout(8000),
    });
    if (!capRes.ok) return null;
    const xml = await capRes.text();

    const segments: TranscriptSegment[] = [];
    const re = /<text start="([\d.]+)" dur="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
      const start = Number(m[1]);
      const dur = Number(m[2]);
      const text = decodeXmlEntities(m[3]);
      if (!text) continue;
      const end = start + Math.max(0.2, dur);
      const parts = text.split(/\s+/).filter(Boolean);
      const wDur = (end - start) / Math.max(parts.length, 1);
      segments.push({
        start,
        end,
        text,
        words: parts.map((w, i) => ({
          w,
          start: start + i * wDur,
          end: start + (i + 1) * wDur,
        })),
      });
    }
    if (!segments.length) return null;
    return {
      language: track.languageCode || "und",
      duration: duration || segments[segments.length - 1].end,
      source: "youtube",
      segments,
    };
  } catch (err) {
    log.warn("captions", "falha ao ler legendas do YouTube", err);
    return null;
  }
}

async function probeLocalMedia(filePath: string): Promise<{
  duration: number;
  resolution: string | null;
}> {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      filePath,
    ]);
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; height?: number }>;
    };
    const dur = Number(parsed?.format?.duration || 0);
    const vs = parsed?.streams?.find((s) => s.codec_type === "video");
    const h = vs?.height;
    const resolution = h ? `${h}p` : null;
    return { duration: dur > 0 ? dur : 60, resolution };
  } catch {
    return { duration: 60, resolution: null };
  }
}

async function extractThumbnail(videoPath: string, thumbPath: string, duration: number): Promise<boolean> {
  try {
    const seek = Math.min(Math.max(duration * 0.15, 0.5), 15);
    await execFileAsync("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-ss",
      seek.toFixed(2),
      "-i",
      videoPath,
      "-frames:v",
      "1",
      "-vf",
      "scale=640:-2",
      thumbPath,
    ]);
    return fs.existsSync(thumbPath);
  } catch {
    return false;
  }
}

const MAX_JOB_LOGS = 200;
const lastLogSaveAt = new Map<string, number>();

export function appendLog(
  video: Video | undefined,
  job: Job | undefined,
  step: JobLogEntry["step"],
  text: string,
  level: JobLogEntry["level"] = "info",
  forceSave = false
): void {
  const clean = String(text || "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
  if (!clean) return;
  const entry: JobLogEntry = { ts: now(), step, level, text: clean };

  if (job) {
    if (!job.logs) job.logs = [];
    job.logs.push(entry);
    if (job.logs.length > MAX_JOB_LOGS) {
      job.logs = job.logs.slice(-MAX_JOB_LOGS);
    }
    job.updated_at = entry.ts;
  }
  if (video) {
    if (!video.logs) video.logs = [];
    video.logs.push(entry);
    if (video.logs.length > MAX_JOB_LOGS) {
      video.logs = video.logs.slice(-MAX_JOB_LOGS);
    }
    const lastSaved = lastLogSaveAt.get(video.id) || 0;
    const msNow = Date.now();
    if (forceSave || level !== "info" || msNow - lastSaved >= 1500) {
      lastLogSaveAt.set(video.id, msNow);
      saveStore();
    }
  }
}

const activeTranscriptions = new Map<string, { controller: AbortController; skipped: boolean }>();

export function skipTranscription(videoId: string, userId: number): { skipped: boolean; status: string } {
  const video = db.videos.get(videoId);
  if (!video || video.user_id !== userId) throw new Error("vídeo não encontrado");
  video.options = { ...(video.options || {}), skip_transcription: true };
  const active = activeTranscriptions.get(videoId);
  const job = [...db.jobs.values()]
    .filter((j) => j.kind === "analyze" && j.payload.includes(videoId) && ["queued", "running"].includes(j.status))
    .sort((a, b) => b.created_at - a.created_at)[0];
  if (active) {
    active.skipped = true;
    active.controller.abort();
  }
  if (job) {
    setJob(job, Math.max(job.progress || 50, 78), "pulando transcrição...");
  }
  appendLog(video, job, "transcribe", "Transcription skipped by user", "info", true);
  saveStore();
  return { skipped: true, status: video.status };
}

/**
 * Transcreve o áudio localmente com faster-whisper. Nunca inventa texto:
 * se falhar, devolve o motivo para ser exibido ao usuário.
 */
async function runWhisper(
  mediaPath: string,
  duration: number,
  job: Job,
  language?: string,
  video?: Video
): Promise<{ transcript: Transcript | null; error: string | null; skipped: boolean }> {
  if (video?.options?.skip_transcription) {
    return { transcript: null, error: null, skipped: true };
  }
  if (!(await hasWhisper())) {
    const msg = "faster-whisper não está instalado no servidor";
    appendLog(video, job, "transcribe", msg, "warn", true);
    return { transcript: null, error: msg, skipped: false };
  }
  const controller = new AbortController();
  const entry = { controller, skipped: false };
  if (video?.id) {
    const prev = activeTranscriptions.get(video.id);
    if (prev) prev.controller.abort();
    activeTranscriptions.set(video.id, entry);
  }
  try {
    const transcript = await transcribeWithWhisper(mediaPath, duration, {
      language,
      signal: controller.signal,
      onStage: (stage) => {
        if (entry.skipped) return;
        if (stage === "extracting-audio") setJob(job, 50, "extraindo o áudio");
        else setJob(job, 60, "transcrevendo o áudio (Whisper)");
      },
      onLog: (msg, level) => {
        appendLog(video, job, "transcribe", msg, level || "info");
      },
    });
    return { transcript, error: null, skipped: false };
  } catch (err) {
    if (entry.skipped || isTranscriptionSkippedError(err) || video?.options?.skip_transcription) {
      appendLog(video, job, "transcribe", "Whisper transcription cancelled (skipped by user)", "info", true);
      return { transcript: null, error: null, skipped: true };
    }
    log.error("whisper", `falha ao transcrever ${path.basename(mediaPath)}`, err);
    const errMsg = err instanceof Error ? err.message : String(err);
    appendLog(video, job, "transcribe", `faster-whisper failed: ${errMsg}`, "warn", true);
    return { transcript: null, error: errMsg, skipped: false };
  } finally {
    if (video?.id && activeTranscriptions.get(video.id) === entry) {
      activeTranscriptions.delete(video.id);
    }
  }
}

function setJob(job: Job, progress: number, message: string): void {
  job.progress = progress;
  job.message = message;
  job.updated_at = now();
}

const IN_PROGRESS = ["queued", "downloading", "transcribing"];

/**
 * Transcrição sempre vem do áudio (Whisper). As legendas do YouTube só entram
 * como último recurso quando o Whisper não está instalado ou falhou.
 */
async function transcribeMedia(
  mediaPath: string,
  duration: number,
  job: Job,
  captions?: { url: string; dir: string; userId?: number },
  video?: Video
): Promise<{ transcript: Transcript; warning: string | null }> {
  if (video?.options?.skip_transcription) {
    appendLog(video, job, "transcribe", "Skipping transcription as requested", "info", true);
    return { transcript: { language: "und", duration, source: "none", segments: [] }, warning: null };
  }
  const w = await runWhisper(mediaPath, duration, job, undefined, video);
  if (w.skipped || video?.options?.skip_transcription) {
    return { transcript: { language: "und", duration, source: "none", segments: [] }, warning: null };
  }
  if (w.transcript) return { transcript: w.transcript, warning: null };

  const warning = `transcrição local falhou: ${w.error}`;
  if (captions) {
    setJob(job, 70, "buscando legendas do YouTube");
    appendLog(video, job, "transcribe", "Trying YouTube captions fallback...", "warn", true);
    const yt =
      (await fetchYouTubeTranscript(captions.url, captions.userId)) ||
      (await downloadSubsWithYtDlp(captions.url, captions.dir, duration, captions.userId));
    if (yt) {
      appendLog(
        video,
        job,
        "transcribe",
        `YouTube captions loaded: ${yt.segments.length} segments (lang=${yt.language})`,
        "info",
        true
      );
      return { transcript: yt, warning: `${warning} — usando legendas do YouTube` };
    }
    appendLog(video, job, "transcribe", "No YouTube captions available", "warn", true);
  }
  return { transcript: { language: "und", duration, source: "none", segments: [] }, warning };
}

export function buildTranscriptFromPlainText(
  text: string,
  duration: number
): Transcript {
  const cleaned = text.replace(/\r\n/g, "\n").trim();
  const safeDur = Math.max(10, duration || 60);
  if (!cleaned) return { language: "und", duration: safeDur, source: "none", segments: [] };

  const lines = cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  // Support optional [mm:ss] or [hh:mm:ss] prefix per line
  const timestamped: Array<{ start?: number; text: string }> = lines.map((line) => {
    const m = line.match(/^\[?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.\d+)?\]?\s+(.+)$/);
    if (m) {
      const h = m[1] ? Number(m[1]) : 0;
      const min = Number(m[2]);
      const sec = Number(m[3]);
      return { start: h * 3600 + min * 60 + sec, text: m[4].trim() };
    }
    return { text: line };
  });

  const segments: TranscriptSegment[] = [];
  const hasTimestamps = timestamped.some((t) => typeof t.start === "number");

  if (hasTimestamps) {
    for (let i = 0; i < timestamped.length; i++) {
      const cur = timestamped[i];
      const start = cur.start ?? (i === 0 ? 0 : segments[segments.length - 1]?.end ?? 0);
      const nextStart = timestamped[i + 1]?.start;
      const end =
        typeof nextStart === "number" && nextStart > start
          ? nextStart
          : Math.min(safeDur, start + Math.max(2, cur.text.split(/\s+/).length * 0.45));
      const wordsArr = cur.text.split(/\s+/).filter(Boolean);
      const wDur = (end - start) / Math.max(wordsArr.length, 1);
      segments.push({
        start,
        end,
        text: cur.text,
        words: wordsArr.map((w, wi) => ({
          w,
          start: start + wi * wDur,
          end: start + (wi + 1) * wDur,
        })),
      });
    }
  } else {
    const totalChars = lines.reduce((acc, l) => acc + l.length, 0) || 1;
    let cursor = 0;
    for (const line of lines) {
      const start = (cursor / totalChars) * safeDur;
      cursor += line.length;
      const end = Math.max(start + 0.5, (cursor / totalChars) * safeDur);
      const wordsArr = line.split(/\s+/).filter(Boolean);
      const wDur = (end - start) / Math.max(wordsArr.length, 1);
      segments.push({
        start: Math.round(start * 100) / 100,
        end: Math.round(end * 100) / 100,
        text: line,
        words: wordsArr.map((w, wi) => ({
          w,
          start: start + wi * wDur,
          end: start + (wi + 1) * wDur,
        })),
      });
    }
  }

  return {
    language: "und",
    duration: Math.max(safeDur, segments[segments.length - 1]?.end ?? safeDur),
    source: "manual",
    segments,
  };
}

function splitWordPunct(token: string): { lead: string; core: string; trail: string } {
  const m = token.match(/^([^\p{L}\p{N}]*)([\p{L}\p{N}'’.-]+?)([^\p{L}\p{N}]*)$/u);
  if (m) return { lead: m[1], core: m[2], trail: m[3] };
  return { lead: "", core: token, trail: "" };
}

/**
 * Aplica substituições de palavras/frases na transcrição preservando ao máximo
 * os timestamps originais palavra a palavra gerados pelo Whisper.
 */
export function patchTranscriptSegments(
  transcript: Transcript,
  replacements: Array<{ find: string; replace: string }>
): { transcript: Transcript; replacements_applied: number } {
  const cloned: Transcript = {
    language: transcript.language || "und",
    duration: transcript.duration || 0,
    source: transcript.source || "manual",
    segments: (transcript.segments || []).map((seg) => ({
      start: seg.start,
      end: seg.end,
      text: seg.text,
      words: (seg.words || []).map((w) => ({ ...w })),
    })),
  };

  let totalApplied = 0;

  for (const rawRule of replacements) {
    const findStr = String(rawRule?.find || "").trim();
    const replaceStr = String(rawRule?.replace ?? "").trim();
    if (!findStr) continue;

    const findTokens = findStr.split(/\s+/).filter(Boolean);
    const repTokens = replaceStr ? replaceStr.split(/\s+/).filter(Boolean) : [];
    const findCores = findTokens.map((t) => splitWordPunct(t).core.toLowerCase() || t.toLowerCase());
    const findExacts = findTokens.map((t) => t.toLowerCase());

    for (const seg of cloned.segments) {
      if (seg.words.length === 0) {
        const parts = seg.text.trim().split(/\s+/).filter(Boolean);
        const wDur = (seg.end - seg.start) / Math.max(parts.length, 1);
        seg.words = parts.map((p, idx) => ({
          w: p,
          start: seg.start + idx * wDur,
          end: seg.start + (idx + 1) * wDur,
        }));
      }

      const words = seg.words;
      if (words.length >= findTokens.length && findTokens.length > 0) {
        const nextWords: TranscriptWord[] = [];
        let i = 0;
        let segChanged = false;
        while (i < words.length) {
          let matched = false;
          if (i + findTokens.length <= words.length) {
            matched = true;
            for (let k = 0; k < findTokens.length; k++) {
              const cand = words[i + k].w.trim();
              const candCore = splitWordPunct(cand).core.toLowerCase();
              if (cand.toLowerCase() !== findExacts[k] && candCore !== findCores[k]) {
                matched = false;
                break;
              }
            }
          }

          if (matched) {
            const first = words[i];
            const last = words[i + findTokens.length - 1];
            const leadPunct = splitWordPunct(first.w.trim()).lead;
            const trailPunct = splitWordPunct(last.w.trim()).trail;
            const spanStart = first.start;
            const spanEnd = Math.max(first.start + 0.04, last.end);

            if (repTokens.length > 0) {
              const step = (spanEnd - spanStart) / repTokens.length;
              for (let r = 0; r < repTokens.length; r++) {
                let tok = repTokens[r];
                if (r === 0 && leadPunct && !tok.startsWith(leadPunct)) tok = `${leadPunct}${tok}`;
                if (r === repTokens.length - 1 && trailPunct && !tok.endsWith(trailPunct)) tok = `${tok}${trailPunct}`;
                nextWords.push({
                  w: tok,
                  start: spanStart + r * step,
                  end: Math.max(spanStart + r * step + 0.02, spanStart + (r + 1) * step),
                });
              }
            }
            i += findTokens.length;
            totalApplied++;
            segChanged = true;
          } else {
            nextWords.push(words[i]);
            i++;
          }
        }
        if (segChanged) {
          seg.words = nextWords;
          seg.text = nextWords.map((w) => w.w).join(" ").trim();
        }
      }
    }
  }

  cloned.segments = cloned.segments.filter((s) => s.text.length > 0);
  return { transcript: cloned, replacements_applied: totalApplied };
}

async function downloadThumbnail(url: string | null, destPath: string): Promise<boolean> {
  if (!url) return false;
  try {
    assertSafeExternalUrl(url);
    const res = await fetch(url, { signal: AbortSignal.timeout(6000), redirect: "error" });
    if (!res.ok) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 500) return false;
    fs.writeFileSync(destPath, buf);
    return true;
  } catch {
    return false;
  }
}

async function tryDownloadDirectMedia(url: string, destPath: string): Promise<boolean> {
  try {
    assertSafeExternalUrl(url);
    const head = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(5000), redirect: "error" }).catch(() => null);
    const ct = head?.headers.get("content-type") || "";
    const isMediaUrl =
      ct.startsWith("video/") || /\.(mp4|mov|webm|mkv)(\?|$)/i.test(url);
    if (!isMediaUrl) return false;

    const res = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: "error" });
    if (!res.ok) return false;
    const len = Number(res.headers.get("content-length") || 0);
    if (len > 200 * 1024 * 1024) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(destPath, buf);
    return true;
  } catch {
    return false;
  }
}

function parseVttTimestamp(ts: string): number {
  const parts = ts.trim().replace(",", ".").split(":");
  if (parts.length === 3) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  }
  if (parts.length === 2) {
    return Number(parts[0]) * 60 + Number(parts[1]);
  }
  return Number(ts) || 0;
}

function parseSubtitleFileToTranscript(
  filePath: string,
  fallbackDuration: number
): Transcript | null {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const ext = path.extname(filePath).toLowerCase();
    const segments: TranscriptSegment[] = [];

    if (ext === ".srv1" || raw.includes("<text ")) {
      const re = /<text start="([\d.]+)" dur="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(raw)) !== null) {
        const start = Number(m[1]);
        const dur = Number(m[2]);
        const text = decodeXmlEntities(m[3]);
        if (!text) continue;
        const end = start + Math.max(0.2, dur);
        const wordsArr = text.split(/\s+/).filter(Boolean);
        const wDur = (end - start) / Math.max(wordsArr.length, 1);
        segments.push({
          start,
          end,
          text,
          words: wordsArr.map((w, i) => ({
            w,
            start: start + i * wDur,
            end: start + (i + 1) * wDur,
          })),
        });
      }
    } else {
      // WebVTT parser
      const blocks = raw.replace(/\r\n/g, "\n").split(/\n{2,}/);
      for (const block of blocks) {
        const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
        const timeIdx = lines.findIndex((l) => l.includes("-->"));
        if (timeIdx === -1) continue;
        const [rawStart, rawEnd] = lines[timeIdx].split("-->").map((s) => s.trim().split(/\s+/)[0]);
        const start = parseVttTimestamp(rawStart);
        const end = Math.max(start + 0.2, parseVttTimestamp(rawEnd));
        const text = lines
          .slice(timeIdx + 1)
          .join(" ")
          .replace(/<[^>]+>/g, "")
          .replace(/\s+/g, " ")
          .trim();
        if (!text || (segments.length > 0 && segments[segments.length - 1].text === text)) continue;
        const wordsArr = text.split(/\s+/).filter(Boolean);
        const wDur = (end - start) / Math.max(wordsArr.length, 1);
        segments.push({
          start,
          end,
          text,
          words: wordsArr.map((w, i) => ({
            w,
            start: start + i * wDur,
            end: start + (i + 1) * wDur,
          })),
        });
      }
    }

    if (!segments.length) return null;
    const base = path.basename(filePath);
    const langMatch = base.match(/\.([a-zA-Z-]+)\.(srv1|vtt)$/);
    return {
      language: langMatch?.[1] || "und",
      duration: Math.max(fallbackDuration || 0, segments[segments.length - 1].end),
      source: "youtube",
      segments,
    };
  } catch {
    return null;
  }
}

async function downloadSubsWithYtDlp(
  url: string,
  vDir: string,
  fallbackDuration: number,
  userId?: number
): Promise<Transcript | null> {
  if (!(await hasYtDlp())) return null;
  try {
    assertSafeExternalUrl(url);
    const outTpl = path.join(vDir, "subs.%(ext)s");
    await execFileAsync(
      "yt-dlp",
      [
        "--skip-download",
        "--write-auto-subs",
        "--write-subs",
        "--sub-langs",
        "pt.*,en.*",
        "--sub-format",
        "srv1/vtt",
        ...buildYtDlpBaseArgs(userId),
        "-o",
        outTpl,
        url,
      ],
      { timeout: 30000, maxBuffer: 5 * 1024 * 1024 }
    );
    const files = fs
      .readdirSync(vDir)
      .filter((f) => f.startsWith("subs.") && (f.endsWith(".srv1") || f.endsWith(".vtt")))
      .sort((a, b) => {
        const aPt = a.includes(".pt") ? 0 : 1;
        const bPt = b.includes(".pt") ? 0 : 1;
        return aPt - bPt;
      });
    for (const f of files) {
      const tr = parseSubtitleFileToTranscript(path.join(vDir, f), fallbackDuration);
      if (tr && tr.segments.length > 0) return tr;
    }
    return null;
  } catch (err) {
    log.warn("captions", "yt-dlp não conseguiu baixar legendas", lastLine((err as { stderr?: string }).stderr || "") || err);
    return null;
  }
}

async function downloadMediaWithYtDlp(
  url: string,
  destPath: string,
  userId?: number,
  onLog?: (text: string, level?: "info" | "warn") => void
): Promise<{ ok: boolean; error?: string }> {
  if (!(await hasYtDlp())) {
    return { ok: false, error: "yt-dlp não está instalado no servidor" };
  }
  assertSafeExternalUrl(url);

  const formatSelector =
    "bv*[height<=1080][ext=mp4]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b";
  const maxFileSize = process.env.CUTSO_MAX_DOWNLOAD_SIZE || "1500M";
  const hasCookies = Boolean(getUserCookiesFilePath(userId));
  const isYouTube = /(?:youtube\.com|youtu\.be)/i.test(url);

  const strategies: Array<{ useCookies: boolean; extractorArgs?: string; label: string }> = [
    { useCookies: true, label: "default" },
  ];
  if (isYouTube) {
    if (hasCookies) {
      strategies.push({
        useCookies: true,
        extractorArgs: "youtube:player_client=tv,web_safari,mweb,web",
        label: "youtube-cookies-fallback",
      });
    }
    strategies.push({
      useCookies: false,
      extractorArgs: "youtube:player_client=android_vr,tv_simply,web",
      label: "youtube-android_vr-fallback",
    });
  }

  let lastReason = "erro desconhecido";
  for (let i = 0; i < strategies.length; i++) {
    const strat = strategies[i];
    const usingCookies = strat.useCookies && hasCookies;
    onLog?.(
      `yt-dlp: starting download (${strat.label}, <=1080p, max ${maxFileSize}, cookies=${usingCookies ? "yes" : "no"})`
    );
    try {
      fs.rmSync(destPath, { force: true });
      await execFileAsync(
        "yt-dlp",
        [
          "-f",
          formatSelector,
          "--merge-output-format",
          "mp4",
          "--max-filesize",
          maxFileSize,
          ...buildYtDlpBaseArgs(userId, {
            useCookies: strat.useCookies,
            extractorArgs: strat.extractorArgs,
          }),
          "-o",
          destPath,
          url,
        ],
        { timeout: 600_000, maxBuffer: 10 * 1024 * 1024 }
      );
      if (fs.existsSync(destPath) && fs.statSync(destPath).size > 1024) {
        const sizeMb = (fs.statSync(destPath).size / 1_048_576).toFixed(1);
        onLog?.(`yt-dlp: downloaded ${sizeMb} MB (${strat.label})`);
        return { ok: true };
      }
      lastReason = `o yt-dlp (${strat.label}) terminou mas não gerou o arquivo`;
      onLog?.(lastReason, "warn");
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr || "";
      lastReason = lastLine(stderr) || (err instanceof Error ? err.message : String(err));
      log.warn("download", `yt-dlp (${strat.label}) falhou para ${url}`, lastReason);
      onLog?.(`yt-dlp (${strat.label}) failed: ${lastReason}`, "warn");

      const shouldRetry =
        /Requested format is not available|HTTP Error 403|Sign in to confirm|not a bot|player response/i.test(
          lastReason + "\n" + stderr
        );
      if (!shouldRetry) break;
      if (i + 1 < strategies.length) {
        onLog?.(`yt-dlp: retrying with ${strategies[i + 1].label}...`);
      }
    }
  }

  return { ok: false, error: lastReason };
}

export function addVideoUrl(
  url: string,
  userId: number,
  options: AnalysisOptions = {},
  preloadedMeta?: Partial<MediaProbe>
): { video_id: string; job_id: string } {
  ensureDirs();
  const vid = newId();
  const jid = newId();
  const ts = now();
  let title = preloadedMeta?.title || url;
  if (!preloadedMeta?.title) {
    try {
      const parsed = new URL(url);
      title = parsed.hostname + parsed.pathname;
    } catch {
      // keep raw url
    }
  }

  const video: Video = {
    id: vid,
    user_id: userId,
    source_url: url,
    title,
    author: preloadedMeta?.author || "Importado por link",
    duration: preloadedMeta?.duration || 180,
    resolution: preloadedMeta?.resolution || null,
    thumbnail_url: preloadedMeta?.thumbnail_url || null,
    thumbnail_path: null,
    path: null,
    has_real_media: false,
    options,
    status: "queued",
    analysis_engine: "pending",
    error: null,
    logs: [],
    created_at: ts,
  };
  const job: Job = {
    id: jid,
    kind: "analyze",
    payload: JSON.stringify({ video_id: vid }),
    user_id: userId,
    status: "queued",
    progress: 10,
    message: "preparando o download",
    error: null,
    logs: [],
    created_at: ts,
    updated_at: ts,
  };
  db.videos.set(vid, video);
  db.jobs.set(jid, job);
  appendLog(
    video,
    job,
    "probe",
    `Queued link analysis (${options.save_as_draft ? "mode=MCP draft" : `focus=${options.focus || "viral"}`})`,
    "info",
    true
  );

  setTimeout(() => void processAnalyzeUrlJob(vid, jid), 50);
  return { video_id: vid, job_id: jid };
}

export async function addVideoFile(
  filePath: string,
  title: string,
  userId: number,
  options: AnalysisOptions = {}
): Promise<{ video_id: string; job_id: string }> {
  ensureDirs();
  const vid = newId();
  const jid = newId();
  const ts = now();
  const vDir = path.join(VIDEOS_DIR, vid);
  fs.mkdirSync(vDir, { recursive: true });
  const ext = path.extname(filePath) || ".mp4";
  const dest = path.join(vDir, `source${ext}`);
  fs.copyFileSync(filePath, dest);

  const sizeMb = (fs.statSync(dest).size / 1_048_576).toFixed(1);
  const media = await probeLocalMedia(dest);
  const thumbPath = path.join(vDir, "thumb.jpg");
  const hasThumb = await extractThumbnail(dest, thumbPath, media.duration);

  const video: Video = {
    id: vid,
    user_id: userId,
    source_url: null,
    title: title || "Vídeo enviado",
    author: "Arquivo local",
    duration: media.duration,
    resolution: media.resolution,
    thumbnail_url: null,
    thumbnail_path: hasThumb ? thumbPath : null,
    path: dest,
    has_real_media: true,
    options,
    status: "queued",
    analysis_engine: "pending",
    error: null,
    logs: [],
    created_at: ts,
  };
  const job: Job = {
    id: jid,
    kind: "analyze",
    payload: JSON.stringify({ video_id: vid }),
    user_id: userId,
    status: "queued",
    progress: 20,
    message: "preparando a transcrição",
    error: null,
    logs: [],
    created_at: ts,
    updated_at: ts,
  };
  db.videos.set(vid, video);
  db.jobs.set(jid, job);
  appendLog(
    video,
    job,
    "download",
    `Uploaded local file (${sizeMb} MB, ${media.resolution || "unknown"}, ${Math.round(media.duration)}s)`,
    "info",
    true
  );

  setTimeout(() => void processAnalyzeFileJob(vid, jid), 50);
  return { video_id: vid, job_id: jid };
}

export function resolveAnalysisEngine(
  v: Video
): "ai" | "gemini" | "mcp" | "heuristic" | "pending" {
  if (v.analysis_engine && v.analysis_engine !== "pending") {
    return v.analysis_engine;
  }
  if (v.status === "ready") {
    const hasMcpClip = [...db.clips.values()].some(
      (c) => c.video_id === v.id && /\bmcp\b/i.test(c.reason || "")
    );
    if (hasMcpClip) return "mcp";
    if (v.ai_label) {
      return /gemini/i.test(v.ai_label) ? "gemini" : "ai";
    }
    return "heuristic";
  }
  return v.analysis_engine ?? "pending";
}

async function finishAnalysis(video: Video, job: Job): Promise<void> {
  if (video.options.save_as_draft) {
    video.status = "draft";
    video.analysis_engine = "pending";
    video.error = null;
    job.status = "done";
    setJob(job, 100, "rascunho salvo para MCP");
    appendLog(video, job, "done", "Saved as MCP draft — ready for AI tools via MCP", "info", true);
    return;
  }

  video.status = "selecting";
  const aiCfg = resolveAiConfig(video.user_id);
  setJob(
    job,
    85,
    aiCfg ? `escolhendo cortes com ${aiCfg.provider_name}` : "selecionando melhores trechos"
  );
  saveStore();
  const res = await generateClipsForVideo(video.id, video.options, undefined, (msg, level) => {
    appendLog(video, job, "select", msg, level || "info");
  });

  video.status = "ready";
  video.analysis_engine = res.engine;
  video.error = null;
  job.status = "done";
  setJob(job, 100, "pronto");
  saveStore();
  appendLog(
    video,
    job,
    "done",
    `Done (${res.engine}): ${res.clips.length} clips ready`,
    "info",
    true
  );
}

function failAnalysis(video: Video, job: Job, err: unknown): void {
  video.status = "failed";
  video.error = err instanceof Error ? err.message.slice(0, 500) : "falha ao analisar";
  job.status = "failed";
  job.error = video.error;
  job.updated_at = now();
  log.error("analyze", `vídeo ${video.id} falhou`, err);
  appendLog(video, job, "error", video.error, "error", true);
}

async function processAnalyzeUrlJob(videoId: string, jobId: string): Promise<void> {
  const video = db.videos.get(videoId);
  const job = db.jobs.get(jobId);
  if (!video || !job) return;

  try {
    const vDir = path.join(VIDEOS_DIR, videoId);
    fs.mkdirSync(vDir, { recursive: true });

    video.status = "downloading";
    job.status = "running";
    setJob(job, 15, "preparando o download");
    const hasCookies = Boolean(getUserCookiesFilePath(video.user_id));
    appendLog(
      video,
      job,
      "probe",
      `Probing metadata for URL (cookies=${hasCookies ? "configured" : "none"})...`,
      "info",
      true
    );

    const url = video.source_url || "";
    const meta = await probeUrlMetadata(url, video.user_id);
    video.title = meta.title;
    video.author = meta.author;
    if (meta.duration_detected || !video.duration) {
      video.duration = meta.duration;
    }
    if (meta.resolution) video.resolution = meta.resolution;
    if (meta.thumbnail_url) video.thumbnail_url = meta.thumbnail_url;
    appendLog(
      video,
      job,
      "probe",
      `Metadata: "${meta.title.slice(0, 80)}" (${meta.duration}s${meta.resolution ? `, ${meta.resolution}` : ""})`,
      "info",
      true
    );

    const thumbPath = path.join(vDir, "thumb.jpg");
    if (await downloadThumbnail(video.thumbnail_url, thumbPath)) {
      video.thumbnail_path = thumbPath;
    }

    setJob(job, 25, "baixando o vídeo");
    // Sem o arquivo de vídeo não há o que cortar nem renderizar: falha explícita.
    const directPath = path.join(vDir, "source.mp4");
    let downloaded = await tryDownloadDirectMedia(url, directPath);
    if (downloaded) {
      const sizeMb = (fs.statSync(directPath).size / 1_048_576).toFixed(1);
      appendLog(video, job, "download", `Direct media file downloaded (${sizeMb} MB)`, "info", true);
    }
    let downloadError: string | undefined;
    if (!downloaded) {
      const dl = await downloadMediaWithYtDlp(url, directPath, video.user_id, (msg, level) => {
        appendLog(video, job, "download", msg, level || "info");
      });
      downloaded = dl.ok;
      downloadError = dl.error;
    }
    if (!downloaded) {
      throw new Error(`não foi possível baixar o vídeo: ${downloadError || "erro desconhecido"}`);
    }

    const localInfo = await probeLocalMedia(directPath);
    video.path = directPath;
    video.has_real_media = true;
    video.duration = localInfo.duration;
    video.resolution = localInfo.resolution;
    appendLog(
      video,
      job,
      "download",
      `Media verified with ffprobe: ${localInfo.resolution || "unknown"} · ${Math.round(localInfo.duration)}s`,
      "info",
      true
    );
    if (await extractThumbnail(directPath, thumbPath, localInfo.duration)) {
      video.thumbnail_path = thumbPath;
    }

    video.status = "transcribing";
    setJob(job, 50, "extraindo o áudio");
    appendLog(video, job, "transcribe", "Starting audio extraction & transcription...", "info", true);
    const { transcript, warning } = await transcribeMedia(
      directPath,
      localInfo.duration,
      job,
      {
        url,
        dir: vDir,
        userId: video.user_id,
      },
      video
    );
    db.transcripts.set(videoId, transcript);
    video.warning = warning;

    await finishAnalysis(video, job);
  } catch (err) {
    failAnalysis(video, job, err);
  }
}

async function processAnalyzeFileJob(videoId: string, jobId: string): Promise<void> {
  const video = db.videos.get(videoId);
  const job = db.jobs.get(jobId);
  if (!video || !job) return;

  try {
    video.status = "transcribing";
    job.status = "running";
    setJob(job, 45, "extraindo o áudio");
    appendLog(video, job, "transcribe", "Starting audio extraction & transcription...", "info", true);

    if (!video.path || !fs.existsSync(video.path)) {
      throw new Error("arquivo de vídeo não encontrado no servidor");
    }
    const { transcript, warning } = await transcribeMedia(video.path, video.duration || 60, job, undefined, video);
    db.transcripts.set(videoId, transcript);
    video.warning = warning;

    await finishAnalysis(video, job);
  } catch (err) {
    failAnalysis(video, job, err);
  }
}

/** Idioma aceito pelo Whisper: "auto" ou um código tipo pt, en, es (pt-BR vira pt). */
function normalizeLanguage(raw?: string): string | undefined {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v || v === "auto") return undefined;
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(v)) {
    throw new Error(`idioma inválido: "${raw}" (use auto, pt, en, es...)`);
  }
  return v.split("-")[0];
}

/** Refaz a transcrição de um vídeo já baixado (útil para corrigir dados antigos). */
export function startTranscription(
  videoId: string,
  userId: number,
  opts: { language?: string } = {}
): { job_id: string } {
  const video = db.videos.get(videoId);
  if (!video || video.user_id !== userId) throw new Error("vídeo não encontrado");
  if (!video.path || !fs.existsSync(video.path)) {
    throw new Error("o arquivo de vídeo não está disponível no servidor; importe o vídeo novamente");
  }
  if ([...IN_PROGRESS, "selecting"].includes(video.status)) {
    throw new Error(`o vídeo ainda está sendo processado (status: ${video.status})`);
  }
  const language = normalizeLanguage(opts.language);

  const jid = newId();
  const ts = now();
  const job: Job = {
    id: jid,
    kind: "analyze",
    payload: JSON.stringify({ video_id: videoId }),
    user_id: userId,
    status: "queued",
    progress: 10,
    message: "preparando a transcrição",
    error: null,
    logs: [],
    created_at: ts,
    updated_at: ts,
  };
  db.jobs.set(jid, job);
  appendLog(
    video,
    job,
    "transcribe",
    `Queued re-transcription (language=${language || "auto"})`,
    "info",
    true
  );
  setTimeout(() => void processTranscribeJob(videoId, jid, language), 50);
  return { job_id: jid };
}

async function processTranscribeJob(videoId: string, jobId: string, language?: string): Promise<void> {
  const video = db.videos.get(videoId);
  const job = db.jobs.get(jobId);
  if (!video || !job || !video.path) return;

  const previousStatus = video.status;
  video.options = { ...(video.options || {}), skip_transcription: false };
  video.status = "transcribing";
  job.status = "running";
  setJob(job, 45, "extraindo o áudio");
  try {
    const w = await runWhisper(video.path, video.duration || 60, job, language, video);
    if (w.skipped || video.options.skip_transcription) {
      job.status = "done";
      setJob(job, 100, "transcrição pulada");
      appendLog(video, job, "done", "Re-transcription skipped by user", "info", true);
      return;
    }
    if (!w.transcript) throw new Error(w.error || "falha na transcrição");
    db.transcripts.set(videoId, w.transcript);
    video.warning = null;
    job.status = "done";
    setJob(job, 100, "pronto");
    appendLog(
      video,
      job,
      "done",
      `Re-transcription complete (${w.transcript.segments.length} segments, lang=${w.transcript.language})`,
      "info",
      true
    );
  } catch (err) {
    video.warning = `transcrição local falhou: ${err instanceof Error ? err.message : String(err)}`;
    job.status = "failed";
    job.error = video.warning;
    job.updated_at = now();
    appendLog(video, job, "error", video.warning, "error", true);
  } finally {
    video.status = previousStatus; // cortes e demais dados continuam intactos
    saveStore();
  }
}

function buildTimeWindowCuts(
  duration: number,
  opts: AnalysisOptions = {}
): SelectedClip[] {
  const start = Math.max(0, Number(opts.trim_start ?? 0));
  const endCap =
    typeof opts.trim_end === "number" && opts.trim_end > start
      ? Math.min(duration, opts.trim_end)
      : duration;
  const span = Math.max(5, endCap - start);
  const minLen = Math.max(5, Number(opts.min_len ?? 20));
  const rawMax = Number(opts.max_len ?? 60);
  const targetLen = Math.max(minLen, Math.min(rawMax, span));
  const maxClips = Math.min(20, Math.max(1, Number(opts.max_clips ?? 8)));

  const out: SelectedClip[] = [];
  let cursor = start;
  let idx = 1;
  while (cursor + 5 <= endCap && out.length < maxClips) {
    const segEnd = Math.min(endCap, cursor + targetLen);
    if (segEnd - cursor < 5) break;
    out.push({
      start: Math.round(cursor * 100) / 100,
      end: Math.round(segEnd * 100) / 100,
      score: 7.0,
      title: `Trecho ${idx}`,
      description: `Recorte de ${Math.round(cursor)}s a ${Math.round(segEnd)}s`,
      hashtags: ["#cutso", "#shorts", "#reels"],
      reason: "divisão automática sem transcrição (edite os tempos ou gere via IA/MCP)",
    });
    cursor = segEnd;
    idx++;
  }
  return out;
}

export function saveManualClips(
  videoId: string,
  clipsInput: Array<{
    start: number;
    end: number;
    title: string;
    description?: string;
    hashtags?: string[] | string;
    score?: number;
    reason?: string;
  }>,
  engine: "ai" | "gemini" | "mcp" | "heuristic" = "mcp",
  opts: { append?: boolean; aiLabel?: string | null; sort?: "score" | "chronological" } = {}
): Clip[] {
  const video = db.videos.get(videoId);
  if (!video) throw new Error("vídeo não encontrado");
  if (IN_PROGRESS.includes(video.status)) {
    throw new Error(`o vídeo ainda está sendo processado (status: ${video.status}); aguarde terminar`);
  }
  if (!Array.isArray(clipsInput) || clipsInput.length === 0) {
    throw new Error("envie ao menos um corte válido");
  }

  // 1) Valida e monta TUDO antes de alterar qualquer dado: uma entrada inválida
  //    não pode apagar os cortes que já existiam.
  const maxDur = Math.max(video.duration || 0, 1);
  const prepared: Clip[] = [];
  clipsInput.forEach((item, idx) => {
    const start = Math.max(0, Number(item.start));
    const end = Math.min(maxDur, Number(item.end));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 2) {
      throw new Error(
        `cada corte precisa ter start < end com pelo menos 2 segundos (corte ${idx + 1}, duração do vídeo: ${Math.round(maxDur)}s)`
      );
    }
    const tags = Array.isArray(item.hashtags)
      ? item.hashtags.map((t) => (String(t).startsWith("#") ? String(t) : `#${t}`)).join(" ")
      : String(item.hashtags || "#cutso #shorts");

    prepared.push({
      id: newId(),
      video_id: videoId,
      title: String(item.title || "Corte selecionado").slice(0, 100),
      description: String(item.description || "").slice(0, 300),
      hashtags: tags,
      start: Math.round(start * 100) / 100,
      end: Math.round(end * 100) / 100,
      score: Math.round(Math.max(1, Math.min(10, Number(item.score ?? 8.5))) * 10) / 10,
      reason: String(item.reason || `gerado via ${engine}`).slice(0, 200),
      created_at: now(),
    });
  });

  // 2) Só agora grava. Por padrão substitui os cortes do vídeo; com append mantém os atuais.
  if (!opts.append) {
    for (const [cid, c] of db.clips.entries()) {
      if (c.video_id === videoId) db.clips.delete(cid);
    }
  }
  for (const clip of prepared) db.clips.set(clip.id, clip);

  video.status = "ready";
  video.analysis_engine = engine;
  video.ai_label = opts.aiLabel ?? null;
  video.error = null;
  saveStore();
  return listClips(videoId, opts.sort ?? "score");
}

export async function generateClipsForVideo(
  videoId: string,
  overrideOpts?: AnalysisOptions,
  forceEngine?: "gemini" | "heuristic",
  onLog?: (text: string, level?: "info" | "warn") => void
): Promise<{ clips: Clip[]; engine: "ai" | "gemini" | "heuristic" }> {
  const video = db.videos.get(videoId);
  if (!video) throw new Error("vídeo não encontrado");
  if (IN_PROGRESS.includes(video.status)) {
    throw new Error(`o vídeo ainda está sendo processado (status: ${video.status}); aguarde terminar`);
  }

  const opts: AnalysisOptions = {
    ...video.options,
    ...overrideOpts,
    save_as_draft: false,
  };
  video.options = opts;

  const tr: Transcript = db.transcripts.get(videoId) || {
    language: "und",
    duration: video.duration || 120,
    source: "none",
    segments: [],
  };

  const logSelect = (msg: string, level: "info" | "warn" = "info") => {
    if (onLog) onLog(msg, level);
    else appendLog(video, undefined, "select", msg, level, true);
  };

  logSelect(
    `Selecting clips (transcript=${tr.segments.length} segments, source=${tr.source}, target=${opts.min_len ?? 20}-${opts.max_len ?? 75}s, focus=${opts.focus || "viral"})`
  );

  let found: SelectedClip[] = [];
  let engine: "ai" | "gemini" | "heuristic" = "heuristic";
  let aiLabel: string | null = null;

  if (forceEngine !== "heuristic" && isAiConfigured(video.user_id) && tr.segments.length > 0) {
    try {
      const cfg = resolveAiConfig(video.user_id);
      logSelect(`Calling ${cfg?.provider_name || "AI"} (${cfg?.model || ""}) to rank and title best clips...`);
      const res = await selectClipsWithAI(tr, video, opts, video.user_id);
      found = res.clips;
      engine = res.provider === "gemini" ? "gemini" : "ai";
      aiLabel = res.engineLabel;
      logSelect(`${res.engineLabel} selected ${found.length} clips`);
    } catch (err) {
      log.warn("ai", "seleção de cortes falhou; usando heurística local", err);
      const reason = err instanceof Error ? err.message : String(err);
      logSelect(`AI failed (${reason}); falling back to local heuristic`, "warn");
      found = [];
    }
  }

  if (engine === "heuristic" || found.length === 0) {
    engine = "heuristic";
    aiLabel = null;
    if (tr.segments.length > 0) {
      found = selectClips(tr, {
        min_len: opts.min_len ?? 20,
        max_len: opts.max_len ?? 75,
        max_clips: opts.max_clips ?? 8,
        trim_start: opts.trim_start,
        trim_end: opts.trim_end,
        focus: opts.focus,
        custom_prompt: opts.custom_prompt,
      });
      logSelect(`Local heuristic scored transcript -> ${found.length} clips`);
    }
    if (found.length === 0) {
      found = buildTimeWindowCuts(video.duration || tr.duration || 120, opts);
      logSelect(`No transcript available -> generated ${found.length} time-window clips`, "warn");
    }
  }

  const saved = saveManualClips(videoId, found, engine, { aiLabel });
  if (!onLog) {
    appendLog(video, undefined, "done", `Saved ${saved.length} clips (${aiLabel || engine})`, "info", true);
  }
  return { clips: saved, engine };
}

export function listClips(
  videoId: string,
  sort: "score" | "chronological" = "score"
): Clip[] {
  const rows = [...db.clips.values()].filter((c) => c.video_id === videoId);
  if (sort === "chronological") {
    return rows.sort((a, b) => a.start - b.start || a.end - b.end);
  }
  return rows.sort((a, b) => b.score - a.score);
}

export function sanitizeClipOptions(
  raw: Record<string, unknown>,
  base?: ClipRenderOptions
): ClipRenderOptions {
  const out: ClipRenderOptions = { ...(base || {}) };
  if (raw.mode !== undefined && raw.mode !== null) {
    const mode = String(raw.mode);
    if (!["fill", "blur"].includes(mode)) {
      throw new Error(`mode inválido: "${mode}" (use fill ou blur)`);
    }
    out.mode = mode as "fill" | "blur";
  }
  if (raw.caption_style !== undefined && raw.caption_style !== null) {
    const cs = String(raw.caption_style);
    if (!["yellow", "white", "violet"].includes(cs)) {
      throw new Error(`caption_style inválido: "${cs}" (use yellow, white ou violet)`);
    }
    out.caption_style = cs as "yellow" | "white" | "violet";
  }
  if (raw.caption_size !== undefined && raw.caption_size !== null) {
    const csz = String(raw.caption_size);
    if (!["sm", "md", "lg", "xl"].includes(csz)) {
      throw new Error(`caption_size inválido: "${csz}" (use sm, md, lg ou xl)`);
    }
    out.caption_size = csz as "sm" | "md" | "lg" | "xl";
  }
  if (raw.title_position !== undefined && raw.title_position !== null) {
    const tp = String(raw.title_position);
    if (!["top", "center", "bottom"].includes(tp)) {
      throw new Error(`title_position inválido: "${tp}" (use top, center ou bottom)`);
    }
    out.title_position = tp as "top" | "center" | "bottom";
  }
  if (raw.title_duration !== undefined && raw.title_duration !== null) {
    const td = String(raw.title_duration);
    if (!["always", "start"].includes(td)) {
      throw new Error(`title_duration inválido: "${td}" (use always ou start)`);
    }
    out.title_duration = td as "always" | "start";
  }
  if (raw.title_background !== undefined && raw.title_background !== null) {
    const tb = String(raw.title_background);
    if (!["none", "dark", "accent"].includes(tb)) {
      throw new Error(`title_background inválido: "${tb}" (use none, dark ou accent)`);
    }
    out.title_background = tb as "none" | "dark" | "accent";
  }
  if (raw.crop_x !== undefined && raw.crop_x !== null) {
    const cx = Number(raw.crop_x);
    if (!Number.isFinite(cx) || cx < 0 || cx > 1) {
      throw new Error("crop_x precisa estar entre 0.0 e 1.0");
    }
    out.crop_x = cx;
  }
  if (raw.captions !== undefined && raw.captions !== null) {
    out.captions = Boolean(raw.captions);
  }
  if (raw.uppercase !== undefined && raw.uppercase !== null) {
    out.uppercase = Boolean(raw.uppercase);
  }
  if (raw.show_title !== undefined && raw.show_title !== null) {
    out.show_title = Boolean(raw.show_title);
  }
  if (raw.show_credits !== undefined && raw.show_credits !== null) {
    out.show_credits = Boolean(raw.show_credits);
  }
  if (raw.credits_text !== undefined && raw.credits_text !== null) {
    out.credits_text = String(raw.credits_text).trim().slice(0, 80);
  }
  return out;
}

export function resolveClipCreditsText(video: Video, explicit?: string): string {
  const custom = String(explicit || "").trim().slice(0, 80);
  if (custom) return custom;
  const author = String(video.author || "").trim();
  const generic = ["importado por link", "arquivo local", "link externo", "external link"];
  if (author && !generic.includes(author.toLowerCase())) {
    return `Créditos: ${author}`.slice(0, 80);
  }
  return "";
}

export function updateClip(c: Clip, body: Record<string, unknown>): Clip {
  const start = body.start !== undefined ? Number(body.start) : c.start;
  const end = body.end !== undefined ? Number(body.end) : c.end;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error("o fim precisa ser maior que o início");
  }
  const clipVideo = db.videos.get(c.video_id);
  if (start < 0 || (clipVideo?.duration && end > clipVideo.duration + 0.5)) {
    throw new Error("os tempos precisam estar dentro da duração do vídeo");
  }
  const rawOptions =
    body.options && typeof body.options === "object" && !Array.isArray(body.options)
      ? { ...(body.options as Record<string, unknown>) }
      : {};
  for (const k of [
    "mode",
    "crop_x",
    "captions",
    "caption_style",
    "caption_size",
    "uppercase",
    "show_title",
    "title_position",
    "title_duration",
    "title_background",
    "show_credits",
    "credits_text",
  ]) {
    if (body[k] !== undefined && rawOptions[k] === undefined) {
      rawOptions[k] = body[k];
    }
  }
  const nextOptions =
    Object.keys(rawOptions).length > 0 ? sanitizeClipOptions(rawOptions, c.options) : c.options;

  if (typeof body.title === "string") c.title = body.title;
  if (typeof body.description === "string") c.description = body.description;
  if (typeof body.hashtags === "string") c.hashtags = body.hashtags;
  c.start = start;
  c.end = end;
  if (nextOptions) c.options = nextOptions;
  saveStore();
  return c;
}

export function startRender(
  clipId: string,
  userId: number,
  options: Record<string, unknown> = {}
): { render_id: string; job_id: string } {
  const clip = db.clips.get(clipId);
  if (!clip) throw new Error("corte não existe");

  // Sem o vídeo original não existe render de verdade (antes gerava imagem estática silenciosa).
  const source = db.videos.get(clip.video_id);
  if (!source || !source.has_real_media || !source.path || !fs.existsSync(source.path)) {
    throw new Error(
      "o vídeo original não está disponível no servidor (download falhou ou arquivo removido); importe o vídeo novamente antes de renderizar"
    );
  }
  const nextClipOptions = sanitizeClipOptions(options, clip.options);
  const dur = clip.end - clip.start;
  const maxSeconds =
    typeof options.max_seconds === "number" && options.max_seconds > 0
      ? Number(options.max_seconds)
      : null;
  if (dur <= 0) throw new Error("fim precisa ser maior que o início");
  if (maxSeconds && dur > maxSeconds) {
    throw new Error(
      `o corte tem ${dur.toFixed(1)}s e o limite configurado é ${maxSeconds.toFixed(0)}s`
    );
  }

  if (Object.keys(nextClipOptions).length > 0) {
    clip.options = nextClipOptions;
  }

  const rid = newId();
  const jid = newId();
  const ts = now();

  db.renders.set(rid, {
    id: rid,
    clip_id: clipId,
    path: null,
    options: JSON.stringify(options),
    status: "queued",
    error: null,
    size: null,
    duration: dur,
    created_at: ts,
  });
  db.jobs.set(jid, {
    id: jid,
    kind: "render",
    payload: JSON.stringify({ render_id: rid }),
    user_id: userId,
    status: "queued",
    progress: 10,
    message: "renderizando",
    error: null,
    created_at: ts,
    updated_at: ts,
  });
  saveStore();

  setTimeout(() => void processRenderJob(rid, jid, clip), 50);
  return { render_id: rid, job_id: jid };
}

export function deleteRender(renderId: string): boolean {
  const r = db.renders.get(renderId);
  if (!r) return false;
  if (r.path) fs.rmSync(r.path, { force: true });
  fs.rmSync(path.join(RENDERS_DIR, `${r.id}.ass`), { force: true });
  db.renders.delete(r.id);
  saveStore();
  return true;
}

export function deleteClip(clipId: string): boolean {
  const c = db.clips.get(clipId);
  if (!c) return false;
  for (const r of [...db.renders.values()]) {
    if (r.clip_id === c.id) {
      if (r.path) fs.rmSync(r.path, { force: true });
      fs.rmSync(path.join(RENDERS_DIR, `${r.id}.ass`), { force: true });
      db.renders.delete(r.id);
    }
  }
  db.clips.delete(c.id);
  saveStore();
  return true;
}

export function deleteVideoProject(videoId: string): boolean {
  const v = db.videos.get(videoId);
  if (!v) return false;
  const active = activeTranscriptions.get(v.id);
  if (active) {
    active.skipped = true;
    active.controller.abort();
    activeTranscriptions.delete(v.id);
  }
  for (const c of listClips(v.id)) {
    for (const r of [...db.renders.values()]) {
      if (r.clip_id === c.id) {
        if (r.path) fs.rmSync(r.path, { force: true });
        fs.rmSync(path.join(RENDERS_DIR, `${r.id}.ass`), { force: true });
        db.renders.delete(r.id);
      }
    }
    db.clips.delete(c.id);
  }
  db.videos.delete(v.id);
  db.transcripts.delete(v.id);
  const videosRoot = path.resolve(VIDEOS_DIR);
  const videoDir = path.resolve(videosRoot, v.id);
  if (videoDir.startsWith(videosRoot + path.sep)) {
    fs.rmSync(videoDir, { recursive: true, force: true });
  }
  saveStore();
  return true;
}

async function processRenderJob(renderId: string, jobId: string, clip: Clip): Promise<void> {
  const r = db.renders.get(renderId);
  const job = db.jobs.get(jobId);
  const video = db.videos.get(clip.video_id);
  if (!r || !job || !video) return;

  r.status = "processing";
  job.status = "running";
  job.progress = 35;
  job.updated_at = now();

  const out = path.join(RENDERS_DIR, `${renderId}.mp4`);
  ensureDirs();

  try {
    const opts = JSON.parse(r.options || "{}") as {
      mode?: "fill" | "blur";
      crop_x?: number;
      captions?: boolean;
      caption_style?: "yellow" | "white" | "violet";
      caption_size?: "sm" | "md" | "lg" | "xl";
      uppercase?: boolean;
      show_title?: boolean;
      title_position?: "top" | "center" | "bottom";
      title_duration?: "always" | "start";
      title_background?: "none" | "dark" | "accent";
      show_credits?: boolean;
      credits_text?: string;
      max_seconds?: number | null;
    };
    const transcript = db.transcripts.get(clip.video_id) || {
      language: "und",
      duration: video.duration || 60,
      source: "none",
      segments: [],
    };

    if (!video.path) throw new Error("vídeo original não disponível");
    const showCredits = opts.show_credits ?? clip.options?.show_credits ?? video.options.show_credits ?? false;
    const creditsText = showCredits
      ? resolveClipCreditsText(video, opts.credits_text ?? clip.options?.credits_text ?? video.options.credits_text)
      : "";
    const info = await renderClip({
      videoPath: video.path,
      transcript,
      start: clip.start,
      end: clip.end,
      outPath: out,
      mode: opts.mode ?? clip.options?.mode ?? video.options.mode ?? "fill",
      cropX: Number(opts.crop_x ?? clip.options?.crop_x ?? 0.5),
      captions: opts.captions ?? clip.options?.captions ?? video.options.captions ?? true,
      captionStyle: opts.caption_style ?? clip.options?.caption_style ?? video.options.caption_style ?? "yellow",
      captionSize: opts.caption_size ?? clip.options?.caption_size ?? video.options.caption_size ?? "md",
      upper: opts.uppercase ?? clip.options?.uppercase ?? video.options.uppercase ?? true,
      title: clip.title,
      showTitle: opts.show_title ?? clip.options?.show_title ?? video.options.show_title ?? false,
      titlePosition: opts.title_position ?? clip.options?.title_position ?? video.options.title_position ?? "top",
      titleDuration: opts.title_duration ?? clip.options?.title_duration ?? video.options.title_duration ?? "always",
      titleBackground: opts.title_background ?? clip.options?.title_background ?? video.options.title_background ?? "none",
      showCredits,
      creditsText,
      maxSeconds: typeof opts.max_seconds === "number" && opts.max_seconds > 0 ? opts.max_seconds : null,
    });

    r.status = "completed";
    r.path = out;
    r.size = info.size;
    r.duration = info.duration;
    r.error = null;
    job.status = "done";
    job.progress = 100;
    job.message = "pronto";
    job.updated_at = now();
    saveStore();
  } catch (err) {
    log.error("render", `render ${renderId} falhou`, err);
    r.status = "failed";
    r.error = err instanceof Error ? err.message.slice(0, 500) : "falha ao renderizar";
    job.status = "failed";
    job.error = r.error;
    job.updated_at = now();
    saveStore();
  }
}

export function startScheduler(): void {
  setInterval(async () => {
    const current = now();
    let dirty = false;
    for (const post of db.posts.values()) {
      if (post.status === "scheduled" && post.scheduled_at <= current) {
        post.status = "publishing";
        dirty = true;
        try {
          const acc = db.accounts.get(post.account_id);
          const render = db.renders.get(post.render_id);
          const prov = getProvider(post.provider);
          if (!acc || !prov) throw new Error("conta ou provedor removido");
          if (!render?.path || !fs.existsSync(render.path)) {
            throw new Error("arquivo do render não existe mais");
          }
          const creds = JSON.parse(acc.credentials || "{}") as Record<string, string>;
          const targets =
            post.channels && post.channels.length > 0
              ? post.channels
              : acc.channels?.map((c) => ({ id: c.id, identifier: c.identifier, name: c.name }));
          const res = await prov.publish(
            render.path,
            post.title,
            post.description,
            creds,
            post.network,
            publicRenderUrl(post.render_id),
            targets
          );
          post.status = "published";
          post.result = JSON.stringify(res);
          post.error = null;
        } catch (err) {
          log.error("scheduler", `post ${post.id} falhou`, err);
          post.status = "failed";
          post.error = err instanceof Error ? err.message.slice(0, 500) : "falha ao publicar";
        }
      }
    }
    if (dirty) saveStore();
  }, 5000);
}
