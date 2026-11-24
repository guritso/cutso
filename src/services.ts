import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isGeminiConfigured, selectClipsWithGemini, transcribeAudioWithGemini } from "./ai.js";
import { publicRenderUrl } from "./auth.js";
import { MAX_REEL_SECONDS, RENDERS_DIR, VIDEOS_DIR, ensureDirs } from "./config.js";
import { getUserCookiesFilePath, getYouTubeCookieHeader } from "./cookies.js";
import { getProvider } from "./providers.js";
import { renderClip } from "./render.js";
import { selectClips, type SelectedClip } from "./select.js";
import {
  db,
  newId,
  now,
  saveStore,
  type AnalysisOptions,
  type Clip,
  type Transcript,
  type TranscriptSegment,
  type Video,
} from "./store.js";

const execFileAsync = promisify(execFile);

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !h ||
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "::1" ||
    h === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) return true;
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return true;
    }
  }
  return false;
}

export function assertSafeExternalUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("link inválido");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("informe um link http(s)");
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error("endereço de rede privada ou local não permitido");
  }
  return parsed;
}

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
  }
  return ytDlpAvailableCache;
}

function buildYtDlpBaseArgs(userId?: number): string[] {
  const args = ["--no-playlist", "--no-warnings", "--js-runtimes", "node"];
  const cookiesPath = getUserCookiesFilePath(userId);
  if (cookiesPath) {
    args.push("--cookies", cookiesPath);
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
      ...buildYtDlpBaseArgs(userId),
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
  } catch {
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
      language: track.languageCode || "pt",
      duration: duration || segments[segments.length - 1].end,
      source: "youtube",
      segments,
    };
  } catch {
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

async function detectSpeechRanges(
  videoPath: string,
  duration: number
): Promise<Array<{ start: number; end: number }>> {
  try {
    const { stderr } = await execFileAsync(
      "ffmpeg",
      [
        "-v",
        "info",
        "-i",
        videoPath,
        "-af",
        "silencedetect=noise=-32dB:d=0.45",
        "-f",
        "null",
        "-",
      ],
      { maxBuffer: 5 * 1024 * 1024 }
    );
    const silences: Array<{ start: number; end: number }> = [];
    let curStart: number | null = null;
    for (const line of stderr.split("\n")) {
      const mStart = line.match(/silence_start:\s*([\d.]+)/);
      if (mStart) curStart = Number(mStart[1]);
      const mEnd = line.match(/silence_end:\s*([\d.]+)/);
      if (mEnd) {
        const end = Number(mEnd[1]);
        silences.push({ start: curStart ?? Math.max(0, end - 0.5), end });
        curStart = null;
      }
    }

    const speechRanges: Array<{ start: number; end: number }> = [];
    let cursor = 0;
    for (const s of silences) {
      if (s.start - cursor >= 1.0) {
        speechRanges.push({ start: cursor, end: s.start });
      }
      cursor = Math.max(cursor, s.end);
    }
    if (duration - cursor >= 1.0) {
      speechRanges.push({ start: cursor, end: duration });
    }
    return speechRanges;
  } catch {
    return [];
  }
}

async function detectAudioSpeechTranscript(
  videoPath: string,
  duration: number
): Promise<Transcript> {
  const speechRanges = await detectSpeechRanges(videoPath, duration);

  if (isGeminiConfigured()) {
    const geminiTr = await transcribeAudioWithGemini(videoPath, duration, speechRanges);
    if (geminiTr && geminiTr.segments.length > 0) {
      return geminiTr;
    }
  }

  if (speechRanges.length >= 1) {
    const segments: TranscriptSegment[] = speechRanges.map((r, idx) => {
      const dur = Math.max(0.5, r.end - r.start);
      const text = `Bloco de áudio ${idx + 1} (${Math.round(dur)}s)`;
      return {
        start: Math.round(r.start * 100) / 100,
        end: Math.round(r.end * 100) / 100,
        text,
        words: [],
      };
    });
    return { language: "pt", duration, source: "audio", segments };
  }

  return { language: "pt", duration, source: "none", segments: [] };
}

export function buildTranscriptFromPlainText(
  text: string,
  duration: number
): Transcript {
  const cleaned = text.replace(/\r\n/g, "\n").trim();
  const safeDur = Math.max(10, duration || 60);
  if (!cleaned) return { language: "pt", duration: safeDur, source: "none", segments: [] };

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
    language: "pt",
    duration: Math.max(safeDur, segments[segments.length - 1]?.end ?? safeDur),
    source: "manual",
    segments,
  };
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
      language: langMatch?.[1] || "pt",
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
  } catch {
    return null;
  }
}

async function downloadMediaWithYtDlp(
  url: string,
  destPath: string,
  userId?: number
): Promise<boolean> {
  if (!(await hasYtDlp())) return false;
  try {
    assertSafeExternalUrl(url);
    await execFileAsync(
      "yt-dlp",
      [
        "-f",
        "bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/b[ext=mp4]/b",
        "--merge-output-format",
        "mp4",
        "--max-filesize",
        "250M",
        ...buildYtDlpBaseArgs(userId),
        "-o",
        destPath,
        url,
      ],
      { timeout: 180000, maxBuffer: 10 * 1024 * 1024 }
    );
    return fs.existsSync(destPath) && fs.statSync(destPath).size > 1024;
  } catch {
    return false;
  }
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
    created_at: ts,
  };
  db.videos.set(vid, video);
  db.jobs.set(jid, {
    id: jid,
    kind: "analyze",
    payload: JSON.stringify({ video_id: vid }),
    user_id: userId,
    status: "queued",
    progress: 10,
    message: options.save_as_draft ? "preparando rascunho para MCP" : "obtendo metadados e legendas",
    error: null,
    created_at: ts,
    updated_at: ts,
  });
  saveStore();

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
    created_at: ts,
  };
  db.videos.set(vid, video);
  db.jobs.set(jid, {
    id: jid,
    kind: "analyze",
    payload: JSON.stringify({ video_id: vid }),
    user_id: userId,
    status: "queued",
    progress: 20,
    message: options.save_as_draft ? "preparando rascunho para MCP" : "analisando áudio do vídeo",
    error: null,
    created_at: ts,
    updated_at: ts,
  });
  saveStore();

  setTimeout(() => void processAnalyzeFileJob(vid, jid), 50);
  return { video_id: vid, job_id: jid };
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
    job.progress = 25;
    job.message = "buscando informações e legendas";
    job.updated_at = now();

    const url = video.source_url || "";
    const meta = await probeUrlMetadata(url, video.user_id);
    video.title = meta.title;
    video.author = meta.author;
    if (meta.duration_detected || !video.duration) {
      video.duration = meta.duration;
    }
    if (meta.resolution) video.resolution = meta.resolution;
    if (meta.thumbnail_url) video.thumbnail_url = meta.thumbnail_url;

    const thumbPath = path.join(vDir, "thumb.jpg");
    if (await downloadThumbnail(video.thumbnail_url, thumbPath)) {
      video.thumbnail_path = thumbPath;
    }

    const directPath = path.join(vDir, "source.mp4");
    const hasDownloadedMedia =
      (await tryDownloadDirectMedia(url, directPath)) ||
      (await downloadMediaWithYtDlp(url, directPath, video.user_id));

    if (hasDownloadedMedia) {
      const localInfo = await probeLocalMedia(directPath);
      video.path = directPath;
      video.has_real_media = true;
      video.duration = localInfo.duration;
      video.resolution = localInfo.resolution;
      if (await extractThumbnail(directPath, thumbPath, localInfo.duration)) {
        video.thumbnail_path = thumbPath;
      }
      video.status = "transcribing";
      job.progress = 60;
      job.message = isGeminiConfigured()
        ? "transcrevendo áudio com Gemini"
        : "extraindo legendas e trechos de fala";

      let transcript: Transcript | null = null;
      if (isGeminiConfigured()) {
        const audioTr = await detectAudioSpeechTranscript(directPath, localInfo.duration);
        if (audioTr.source === "gemini" && audioTr.segments.length > 0) {
          transcript = audioTr;
        }
      }
      if (!transcript) {
        transcript =
          (await fetchYouTubeTranscript(url, video.user_id)) ||
          (await downloadSubsWithYtDlp(url, vDir, localInfo.duration, video.user_id));
      }
      if (!transcript) {
        transcript = await detectAudioSpeechTranscript(directPath, localInfo.duration);
      }
      db.transcripts.set(videoId, transcript);
    } else {
      video.status = "transcribing";
      job.progress = 60;
      job.message = "extraindo legendas do link";
      const ytTranscript =
        (await fetchYouTubeTranscript(url, video.user_id)) ||
        (await downloadSubsWithYtDlp(url, vDir, video.duration || 180, video.user_id));
      const transcript: Transcript = ytTranscript || {
        language: "pt",
        duration: video.duration || 180,
        source: "none",
        segments: [],
      };
      db.transcripts.set(videoId, transcript);
    }

    if (video.options.save_as_draft) {
      video.status = "draft";
      video.analysis_engine = "pending";
      video.error = null;
      job.status = "done";
      job.progress = 100;
      job.message = "rascunho salvo para MCP";
      job.updated_at = now();
      saveStore();
      return;
    }

    video.status = "selecting";
    job.progress = 85;
    job.message = isGeminiConfigured() ? "gerando cortes com Gemini AI" : "selecionando melhores trechos";
    job.updated_at = now();

    await generateClipsForVideo(videoId, video.options);

    video.status = "ready";
    video.error = null;
    job.status = "done";
    job.progress = 100;
    job.message = "pronto";
    job.updated_at = now();
    saveStore();
  } catch (err) {
    video.status = "failed";
    video.error = err instanceof Error ? err.message.slice(0, 500) : "falha ao analisar";
    job.status = "failed";
    job.error = video.error;
    job.updated_at = now();
    saveStore();
  }
}

async function processAnalyzeFileJob(videoId: string, jobId: string): Promise<void> {
  const video = db.videos.get(videoId);
  const job = db.jobs.get(jobId);
  if (!video || !job) return;

  try {
    video.status = "transcribing";
    job.status = "running";
    job.progress = 45;
    job.message = isGeminiConfigured()
      ? "transcrevendo áudio com Gemini"
      : "analisando ritmo e pausas no áudio";
    job.updated_at = now();

    const transcript: Transcript = video.path
      ? await detectAudioSpeechTranscript(video.path, video.duration || 60)
      : { language: "pt", duration: video.duration || 60, source: "none", segments: [] };

    db.transcripts.set(videoId, transcript);

    if (video.options.save_as_draft) {
      video.status = "draft";
      video.analysis_engine = "pending";
      video.error = null;
      job.status = "done";
      job.progress = 100;
      job.message = "rascunho salvo para MCP";
      job.updated_at = now();
      saveStore();
      return;
    }

    video.status = "selecting";
    job.progress = 85;
    job.message = isGeminiConfigured() ? "gerando cortes com Gemini AI" : "selecionando melhores cortes";
    job.updated_at = now();

    await generateClipsForVideo(videoId, video.options);

    video.status = "ready";
    video.error = null;
    job.status = "done";
    job.progress = 100;
    job.message = "pronto";
    job.updated_at = now();
    saveStore();
  } catch (err) {
    video.status = "failed";
    video.error = err instanceof Error ? err.message.slice(0, 500) : "falha ao analisar";
    job.status = "failed";
    job.error = video.error;
    job.updated_at = now();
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
  const targetLen = Math.max(minLen, Math.min(rawMax, MAX_REEL_SECONDS, span));
  const maxClips = Math.min(8, Math.max(1, Number(opts.max_clips ?? 6)));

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
  engine: "gemini" | "mcp" | "heuristic" = "mcp"
): Clip[] {
  const video = db.videos.get(videoId);
  if (!video) throw new Error("vídeo não encontrado");
  if (!Array.isArray(clipsInput) || clipsInput.length === 0) {
    throw new Error("envie ao menos um corte válido");
  }

  for (const [cid, c] of db.clips.entries()) {
    if (c.video_id === videoId) db.clips.delete(cid);
  }

  const maxDur = Math.max(video.duration || 0, 1);
  for (const item of clipsInput) {
    const start = Math.max(0, Number(item.start));
    const end = Math.min(maxDur, Number(item.end));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 2) {
      throw new Error("cada corte precisa ter start < end com pelo menos 2 segundos");
    }
    const tags = Array.isArray(item.hashtags)
      ? item.hashtags.map((t) => (String(t).startsWith("#") ? String(t) : `#${t}`)).join(" ")
      : String(item.hashtags || "#cutso #shorts");

    const cid = newId();
    db.clips.set(cid, {
      id: cid,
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
  }

  video.status = "ready";
  video.analysis_engine = engine;
  video.error = null;
  saveStore();
  return listClips(videoId);
}

export async function generateClipsForVideo(
  videoId: string,
  overrideOpts?: AnalysisOptions,
  forceEngine?: "gemini" | "heuristic"
): Promise<{ clips: Clip[]; engine: "gemini" | "heuristic" }> {
  const video = db.videos.get(videoId);
  if (!video) throw new Error("vídeo não encontrado");

  const opts: AnalysisOptions = {
    ...video.options,
    ...overrideOpts,
    save_as_draft: false,
  };
  video.options = opts;

  const tr: Transcript = db.transcripts.get(videoId) || {
    language: "pt",
    duration: video.duration || 120,
    source: "none",
    segments: [],
  };

  let found: SelectedClip[] = [];
  let engine: "gemini" | "heuristic" = "heuristic";

  const canUseGemini =
    forceEngine !== "heuristic" &&
    isGeminiConfigured() &&
    tr.segments.length > 0 &&
    tr.source !== "audio";

  if (canUseGemini) {
    found = await selectClipsWithGemini(tr, video, opts);
    engine = "gemini";
  } else {
    if (tr.segments.length > 0) {
      found = selectClips(tr, {
        min_len: opts.min_len ?? 20,
        max_len: opts.max_len ?? 75,
        max_clips: opts.max_clips ?? 12,
        trim_start: opts.trim_start,
        trim_end: opts.trim_end,
        focus: opts.focus,
        custom_prompt: opts.custom_prompt,
      });
    }
    if (found.length === 0) {
      found = buildTimeWindowCuts(video.duration || tr.duration || 120, opts);
    }
    engine = "heuristic";
  }

  const saved = saveManualClips(videoId, found, engine);
  return { clips: saved, engine };
}

export function listClips(videoId: string): Clip[] {
  return [...db.clips.values()]
    .filter((c) => c.video_id === videoId)
    .sort((a, b) => b.score - a.score);
}

export function startRender(
  clipId: string,
  userId: number,
  options: Record<string, unknown> = {}
): { render_id: string; job_id: string } {
  const clip = db.clips.get(clipId);
  if (!clip) throw new Error("corte não existe");
  const dur = clip.end - clip.start;
  const maxSeconds =
    options.max_seconds === null ? null : Number(options.max_seconds ?? MAX_REEL_SECONDS);
  if (dur <= 0) throw new Error("fim precisa ser maior que o início");
  if (maxSeconds && dur > maxSeconds) {
    throw new Error(
      `o corte tem ${dur.toFixed(1)}s e o limite é ${maxSeconds.toFixed(0)}s (Reels do Instagram/Facebook)`
    );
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
      uppercase?: boolean;
      max_seconds?: number | null;
    };
    const transcript = db.transcripts.get(clip.video_id) || {
      language: "pt",
      duration: video.duration || 60,
      source: "none",
      segments: [],
    };

    const info = await renderClip({
      videoPath: video.path,
      thumbnailPath: video.thumbnail_path,
      transcript,
      start: clip.start,
      end: clip.end,
      outPath: out,
      mode: opts.mode ?? video.options.mode ?? "fill",
      cropX: Number(opts.crop_x ?? 0.5),
      captions: opts.captions ?? video.options.captions ?? true,
      captionStyle: opts.caption_style ?? video.options.caption_style ?? "yellow",
      upper: opts.uppercase ?? video.options.uppercase ?? true,
      maxSeconds: opts.max_seconds === null ? null : (opts.max_seconds ?? MAX_REEL_SECONDS),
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
          const res = await prov.publish(
            render.path,
            post.title,
            post.description,
            creds,
            post.network,
            publicRenderUrl(post.render_id)
          );
          post.status = "published";
          post.result = JSON.stringify(res);
          post.error = null;
        } catch (err) {
          post.status = "failed";
          post.error = err instanceof Error ? err.message.slice(0, 500) : "falha ao publicar";
        }
      }
    }
    if (dirty) saveStore();
  }, 5000);
}
