import { matchesCaptionLanguage, pendingCaptionWarning, translatedTranscript } from "./captionLanguage.js";
import { translateCaptionBatch } from "./ai.js";
import { onCommit } from "./database.js";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { isAiConfigured, resolveAiConfig, selectClipsWithAI, truncateClean } from "./ai.js";
import { publicRenderUrl } from "./auth.js";
import { RENDERS_DIR, VIDEOS_DIR, ensureDirs } from "./config.js";
import { checkPotProvider, getUserCookiesFilePath, getYouTubeCookieHeader } from "./cookies.js";
import { lastLine, log } from "./log.js";
import { assertSafeExternalUrl } from "./net.js";
import { getProvider } from "./providers.js";
import { renderClip } from "./render.js";
import { analyzeFraming, DEFAULT_FACE_MIN_HEIGHT, DEFAULT_MIN_SEGMENT, sanitizeSmartFraming, SMART_FRAMING_REVISION } from "./smartFraming.js";
import { selectClips, type SelectedClip } from "./select.js";
import { hasWhisper, hasWhisperCached, isTranscriptionSkippedError, transcribeWithWhisper } from "./transcribe.js";
import {
  db,
  newId,
  now,
  claimScheduledPost,
  findEntityJob,
  transaction,
  type AnalysisOptions,
  type Clip,
  type ClipRenderOptions,
  type Job,
  type JobLogEntry,
  type Render,
  type LayoutSegment,
  type Transcript,
  type TranscriptSegment,
  type TranscriptWord,
  type Video,
} from "./store.js";

const execFileAsync = promisify(execFile);
const stateEmitter = new EventEmitter();
stateEmitter.setMaxListeners(250);

export class MaintenanceModeError extends Error {
  status = 503;
  constructor(
    message = "Server is in maintenance mode for an upcoming update; active tasks are finishing."
  ) {
    super(message);
    this.name = "MaintenanceModeError";
  }
}

export class ShutdownInterruptedError extends Error {
  isShutdown = true;
  constructor(message = "paused for server update") {
    super(message);
    this.name = "ShutdownInterruptedError";
  }
}

export function isShutdownError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (err instanceof ShutdownInterruptedError) return true;
  const e = err as { name?: string; isShutdown?: boolean };
  return Boolean(e.isShutdown) || (shuttingDown && e.name === "AbortError");
}

function combineAbortSignals(a?: AbortSignal, b?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const ctrl = new AbortController();
  const onAbortA = () => ctrl.abort();
  const onAbortB = () => ctrl.abort();
  if (a?.aborted || b?.aborted) {
    ctrl.abort();
    return { signal: ctrl.signal, cleanup: () => {} };
  }
  a?.addEventListener("abort", onAbortA, { once: true });
  b?.addEventListener("abort", onAbortB, { once: true });
  return {
    signal: ctrl.signal,
    cleanup: () => {
      a?.removeEventListener("abort", onAbortA);
      b?.removeEventListener("abort", onAbortB);
    },
  };
}

let manualMaintenanceMode = false;
let shuttingDown = false;
let shutdownPromise: Promise<void> | null = null;
let schedulerTimer: ReturnType<typeof setInterval> | null = null;

function envMaintenanceLocked(): boolean {
  const v = String(process.env.CUTSO_MAINTENANCE || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function isShuttingDown(): boolean {
  return shuttingDown;
}

export function isMaintenanceMode(): boolean {
  return manualMaintenanceMode || envMaintenanceLocked() || shuttingDown;
}

export function setMaintenanceMode(enabled: boolean): void {
  manualMaintenanceMode = Boolean(enabled);
  emitStateChange("system:maintenance");
}

export function assertAcceptingNewJobs(): void {
  if (shuttingDown) {
    throw new MaintenanceModeError("Server is shutting down for an update; please retry shortly.");
  }
  if (isMaintenanceMode()) {
    throw new MaintenanceModeError(
      "Server is in maintenance mode for an upcoming update; active tasks are finishing."
    );
  }
}

export function getSystemStatus(): {
  maintenance_mode: boolean;
  manual_maintenance: boolean;
  env_locked: boolean;
  shutting_down: boolean;
  active_videos: number;
  active_renders: number;
  active_workers: number;
  active_total: number;
  safe_to_restart: boolean;
} {
  const activeVideos = [...db.videos.values()].filter((v) =>
    ["queued", "downloading", "transcribing", "selecting"].includes(v.status)
  ).length;
  const activeRenders = [...db.renders.values()].filter((r) =>
    ["queued", "processing"].includes(r.status)
  ).length;
  const activeTotal = activeVideos + activeRenders;
  return {
    maintenance_mode: isMaintenanceMode(),
    manual_maintenance: manualMaintenanceMode,
    env_locked: envMaintenanceLocked(),
    shutting_down: shuttingDown,
    active_videos: activeVideos,
    active_renders: activeRenders,
    active_workers: activeWorkers.size,
    active_total: activeTotal,
    safe_to_restart: !shuttingDown && activeTotal === 0,
  };
}

interface ActiveWorker {
  key: string;
  kind: "video" | "render";
  entityId: string;
  jobId: string;
  controller: AbortController;
  promise: Promise<void>;
}

interface QueuedTask {
  key: string;
  kind: "video" | "render";
  entityId: string;
  jobId: string;
  run: (signal: AbortSignal) => Promise<void>;
}

const activeWorkers = new Map<string, ActiveWorker>();
const queuedVideoTasks: QueuedTask[] = [];
const queuedRenderTasks: QueuedTask[] = [];
const VIDEO_CONCURRENCY = Math.max(1, Number(process.env.CUTSO_VIDEO_CONCURRENCY || 1) || 1);
const RENDER_CONCURRENCY = Math.max(1, Number(process.env.CUTSO_RENDER_CONCURRENCY || 1) || 1);

function runningCount(kind: "video" | "render"): number {
  let n = 0;
  for (const w of activeWorkers.values()) {
    if (w.kind === kind) n++;
  }
  return n;
}

function pumpQueues(): void {
  if (shuttingDown) return;

  while (runningCount("video") < VIDEO_CONCURRENCY && queuedVideoTasks.length > 0) {
    const task = queuedVideoTasks.shift()!;
    if (activeWorkers.has(task.key)) continue;
    startWorker(task);
  }

  while (runningCount("render") < RENDER_CONCURRENCY && queuedRenderTasks.length > 0) {
    const task = queuedRenderTasks.shift()!;
    if (activeWorkers.has(task.key)) continue;
    startWorker(task);
  }
}

function startWorker(task: QueuedTask): void {
  const controller = new AbortController();
  const worker: ActiveWorker = {
    key: task.key,
    kind: task.kind,
    entityId: task.entityId,
    jobId: task.jobId,
    controller,
    promise: Promise.resolve(),
  };
  worker.promise = (async () => {
    try {
      await task.run(controller.signal);
    } catch (err) {
      log.error("worker", `unhandled error in ${task.key}`, err);
    } finally {
      if (activeWorkers.get(task.key) === worker) {
        activeWorkers.delete(task.key);
      }
      pumpQueues();
    }
  })();
  activeWorkers.set(task.key, worker);
}

function enqueueVideoTask(
  videoId: string,
  jobId: string,
  run: (signal: AbortSignal) => Promise<void>
): void {
  const key = `video:${videoId}`;
  if (activeWorkers.has(key) || queuedVideoTasks.some((t) => t.key === key)) return;
  queuedVideoTasks.push({ key, kind: "video", entityId: videoId, jobId, run });
  setTimeout(() => pumpQueues(), 25);
}

function enqueueRenderTask(renderId: string, jobId: string): void {
  const key = `render:${renderId}`;
  if (activeWorkers.has(key) || queuedRenderTasks.some((t) => t.key === key)) return;
  queuedRenderTasks.push({
    key,
    kind: "render",
    entityId: renderId,
    jobId,
    run: (signal) => processRenderJob(renderId, jobId, signal),
  });
  setTimeout(() => pumpQueues(), 25);
}

function cancelQueuedOrActiveEntity(kind: "video" | "render", entityId: string): void {
  const key = `${kind}:${entityId}`;
  const list = kind === "video" ? queuedVideoTasks : queuedRenderTasks;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].key === key) list.splice(i, 1);
  }
  const active = activeWorkers.get(key);
  if (active) active.controller.abort();
}

export function resetQueuesForTest(): void {
  queuedVideoTasks.length = 0;
  queuedRenderTasks.length = 0;
  for (const w of activeWorkers.values()) w.controller.abort();
  activeWorkers.clear();
  manualMaintenanceMode = false;
  shuttingDown = false;
  shutdownPromise = null;
}

function emitKeysForJob(job: Job): string[] {
  const keys = [`job:${job.id}`];
  try {
    const p = JSON.parse(job.payload || "{}") as { video_id?: string; render_id?: string };
    if (p.video_id) keys.push(`video:${p.video_id}`);
    if (p.render_id) keys.push(`render:${p.render_id}`);
  } catch {
    // ignore invalid payload
  }
  return keys;
}

export function emitStateChange(...keys: string[]): void {
  onCommit(() => {
    for (const k of new Set(keys)) {
      if (k) stateEmitter.emit(k);
    }
  });
}

export async function waitForKeyCondition<T>(
  key: string,
  checkFn: () => { done: boolean; value: T },
  timeoutSeconds = 45,
  onProgressTick?: (val: T) => void
): Promise<{ timed_out: boolean; value: T }> {
  const initial = checkFn();
  if (initial.done) return { timed_out: false, value: initial.value };

  const clampedSec = Math.max(0, Math.min(60, Number(timeoutSeconds) || 45));
  if (clampedSec <= 0) return { timed_out: true, value: initial.value };

  return await new Promise<{ timed_out: boolean; value: T }>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    let tickTimer: ReturnType<typeof setInterval> | undefined;

    const cleanup = () => {
      stateEmitter.off(key, onChange);
      clearTimeout(timer);
      if (tickTimer) clearInterval(tickTimer);
    };

    const onChange = () => {
      if (settled) return;
      const cur = checkFn();
      if (cur.done) {
        settled = true;
        cleanup();
        resolve({ timed_out: false, value: cur.value });
      }
    };

    stateEmitter.on(key, onChange);

    if (onProgressTick) {
      tickTimer = setInterval(() => {
        if (settled) return;
        const cur = checkFn();
        onProgressTick(cur.value);
        if (cur.done) {
          settled = true;
          cleanup();
          resolve({ timed_out: false, value: cur.value });
        }
      }, 3000);
    }

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      const finalCheck = checkFn();
      resolve({ timed_out: !finalCheck.done, value: finalCheck.value });
    }, Math.round(clampedSec * 1000));
  });
}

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

async function fetchYouTubeWatchHtml(
  ytId: string,
  userId?: number,
  workerSignal?: AbortSignal
): Promise<string | null> {
  if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
  const cookieHeader = getYouTubeCookieHeader(userId);
  const combo = combineAbortSignals(AbortSignal.timeout(9000), workerSignal);
  try {
    const pageRes = await fetch(`https://www.youtube.com/watch?v=${ytId}`, {
      headers: {
        "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
        Cookie: cookieHeader,
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      },
      signal: combo.signal,
    });
    if (!pageRes.ok) return null;
    return await pageRes.text();
  } catch (err) {
    if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
    return null;
  } finally {
    combo.cleanup();
  }
}

async function fetchYouTubePlayerJson(
  ytId: string,
  userId?: number,
  workerSignal?: AbortSignal
): Promise<{
  duration: number;
  title?: string;
  author?: string;
  captionTracks?: Array<{ baseUrl?: string; languageCode?: string; kind?: string }>;
} | null> {
  if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
  const cookieHeader = getYouTubeCookieHeader(userId);
  const clients: Array<{
    clientName: string;
    clientVersion: string;
    userAgent: string;
    useCookies: boolean;
    androidSdkVersion?: number;
  }> = [
    {
      clientName: "WEB",
      clientVersion: "2.20241120.01.00",
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      useCookies: true,
    },
    {
      clientName: "ANDROID",
      clientVersion: "20.10.38",
      androidSdkVersion: 30,
      userAgent: "com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip",
      useCookies: false,
    },
    {
      clientName: "IOS",
      clientVersion: "20.10.4",
      userAgent: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
      useCookies: false,
    },
  ];

  let fallbackMeta: { duration: number; title?: string; author?: string } | null = null;
  for (const c of clients) {
    if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
    const combo = combineAbortSignals(AbortSignal.timeout(7000), workerSignal);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "User-Agent": c.userAgent,
      };
      if (c.useCookies && cookieHeader) headers.Cookie = cookieHeader;

      const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
        method: "POST",
        headers,
        body: JSON.stringify({
          videoId: ytId,
          context: {
            client: {
              clientName: c.clientName,
              clientVersion: c.clientVersion,
              ...(c.androidSdkVersion ? { androidSdkVersion: c.androidSdkVersion } : {}),
              hl: "pt",
              gl: "BR",
            },
          },
        }),
        signal: combo.signal,
      });
      if (!res.ok) continue;
      const json = (await res.json()) as {
        videoDetails?: { lengthSeconds?: string; title?: string; author?: string };
        captions?: {
          playerCaptionsTracklistRenderer?: {
            captionTracks?: Array<{ baseUrl?: string; languageCode?: string; kind?: string }>;
          };
        };
      };
      const dur = Number(json?.videoDetails?.lengthSeconds || 0);
      const tracks = json?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (!fallbackMeta && (dur > 0 || json?.videoDetails?.title)) {
        fallbackMeta = {
          duration: dur > 0 ? dur : 0,
          title: json?.videoDetails?.title,
          author: json?.videoDetails?.author,
        };
      }
      if (tracks && tracks.length > 0) {
        return {
          duration: dur > 0 ? dur : fallbackMeta?.duration || 0,
          title: json?.videoDetails?.title || fallbackMeta?.title,
          author: json?.videoDetails?.author || fallbackMeta?.author,
          captionTracks: tracks,
        };
      }
    } catch (err) {
      if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
    } finally {
      combo.cleanup();
    }
  }
  return fallbackMeta;
}

let ytDlpAvailableCache: boolean | null = null;

async function hasYtDlp(): Promise<boolean> {
  if (ytDlpAvailableCache !== null) return ytDlpAvailableCache;
  try {
    await execFileAsync("yt-dlp", ["--version"], { timeout: 3000 });
    ytDlpAvailableCache = true;
  } catch {
    ytDlpAvailableCache = false;
    log.error("yt-dlp", "yt-dlp not found in PATH: URL downloads (YouTube, etc.) will fail");
  }
  return ytDlpAvailableCache;
}

function buildYtDlpBaseArgs(
  userId?: number,
  opts: { quiet?: boolean; useCookies?: boolean; extractorArgs?: string; potUrl?: string; ipv4?: boolean; verbose?: boolean } = {}
): string[] {
  const args = [
    "--no-playlist",
    "--js-runtimes",
    "node",
    "--remote-components",
    "ejs:github",
  ];
  if (opts.quiet) args.push("--no-warnings");
  if (opts.verbose && !opts.quiet) args.push("-v");
  if (opts.ipv4) args.push("-4");
  if (opts.potUrl) {
    args.push("--extractor-args", `youtubepot-bgutilhttp:base_url=${opts.potUrl}`);
  }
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
  assertSafeExternalUrl(url);
  const pot = await checkPotProvider();
  const potUrl = pot.available ? pot.url : undefined;
  const hasCookies = Boolean(getUserCookiesFilePath(userId));
  const isYouTube = /(?:youtube\.com|youtu\.be)/i.test(url);
  const attempts: Array<{ useCookies: boolean; potUrl?: string; ipv4?: boolean; extractorArgs?: string }> = potUrl
    ? [
        { useCookies: false, potUrl },
        ...(isYouTube
          ? [{ useCookies: false, potUrl, ipv4: true, extractorArgs: "youtube:player_client=mweb,tv_simply,web_safari" }]
          : []),
        ...(hasCookies ? [{ useCookies: true, potUrl, ipv4: true }] : []),
      ]
    : [{ useCookies: true }];

  for (const att of attempts) {
    try {
      const args = [
        "--dump-single-json",
        "--no-download",
        ...buildYtDlpBaseArgs(userId, {
          quiet: true,
          useCookies: att.useCookies,
          potUrl: att.potUrl,
          ipv4: att.ipv4,
          extractorArgs: att.extractorArgs,
        }),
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
      log.warn("yt-dlp", "failed to read metadata", lastLine((err as { stderr?: string }).stderr || "") || err);
    }
  }
  return null;
}

export async function probeUrlMetadata(url: string, userId?: number): Promise<MediaProbe> {
  const parsed = assertSafeExternalUrl(url);
  const ytId = extractYouTubeId(url);
  let title = parsed.hostname + parsed.pathname;
  let author = "External link";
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
        if (data.author_name && author === "External link") author = data.author_name;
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
      if (player?.author && author === "External link") {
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

function extractJsonArrayAfterKey(text: string, key: string): unknown[] | null {
  const idx = text.indexOf(`"${key}":`);
  if (idx === -1) return null;
  const start = text.indexOf("[", idx + key.length + 3);
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length && i - start < 200_000; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1));
          return Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function fetchYouTubeTranscript(
  url: string,
  userId?: number,
  workerSignal?: AbortSignal,
  target?: string
): Promise<Transcript | null> {
  const ytId = extractYouTubeId(url);
  if (!ytId) return null;
  if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
  try {
    const html = await fetchYouTubeWatchHtml(ytId, userId, workerSignal);
    let duration = html ? extractDurationFromWatchHtml(html) : 0;
    let tracks: Array<{ baseUrl?: string; languageCode?: string; kind?: string }> = [];

    if (html) {
      const parsedTracks = extractJsonArrayAfterKey(html, "captionTracks");
      if (parsedTracks) {
        tracks = parsedTracks as typeof tracks;
      }
    }

    if (!tracks.length) {
      const player = await fetchYouTubePlayerJson(ytId, userId, workerSignal);
      if (player) {
        if (!duration && player.duration > 0) duration = player.duration;
        if (player.captionTracks?.length) tracks = player.captionTracks;
      }
    }
    if (!tracks.length) return null;

    const track =
      tracks.find(t => matchesCaptionLanguage(t.languageCode, target) && t.kind !== "asr") ||
      tracks.find(t => matchesCaptionLanguage(t.languageCode, target)) ||
      tracks.find((t) => t.languageCode?.startsWith("pt") && t.kind !== "asr") ||
      tracks.find((t) => t.languageCode?.startsWith("pt")) ||
      tracks.find((t) => t.languageCode?.startsWith("en") && t.kind !== "asr") ||
      tracks.find((t) => t.languageCode?.startsWith("en")) ||
      tracks.find((t) => t.kind !== "asr") ||
      tracks[0];

    if (!track?.baseUrl) return null;

    const capCombo = combineAbortSignals(AbortSignal.timeout(8000), workerSignal);
    const capRes = await fetch(track.baseUrl, {
      headers: {
        Cookie: getYouTubeCookieHeader(userId),
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      },
      signal: capCombo.signal,
    }).finally(() => capCombo.cleanup());
    if (!capRes.ok) return null;
    const xml = await capRes.text();

    const segments: TranscriptSegment[] = [];
    const re = /<text start="([\d.]+)" dur="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
      const start = Number(m[1]);
      const dur = Number(m[2]);
      const text = decodeXmlEntities(m[3].replace(/<[^>]+>/g, " "));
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

    // Fallback for timedtext format 3 (<p t="ms" d="ms">...<s>word</s></p>)
    if (!segments.length && xml.includes("<p ")) {
      const pRe = /<p\b[^>]*\bt="(\d+)"[^>]*\bd="(\d+)"[^>]*>([\s\S]*?)<\/p>/g;
      let pm: RegExpExecArray | null;
      while ((pm = pRe.exec(xml)) !== null) {
        const start = Number(pm[1]) / 1000;
        const dur = Math.max(0.2, Number(pm[2]) / 1000);
        const end = start + dur;
        const rawInner = pm[3];
        const text = decodeXmlEntities(rawInner.replace(/<[^>]+>/g, " "));
        if (!text) continue;

        const words: TranscriptWord[] = [];
        const sRe = /<s\b(?:[^>]*\bt="(\d+)")?[^>]*>([\s\S]*?)<\/s>/g;
        let sm: RegExpExecArray | null;
        const timedTokens: Array<{ start: number; w: string }> = [];
        while ((sm = sRe.exec(rawInner)) !== null) {
          const wText = decodeXmlEntities(sm[2]);
          if (!wText) continue;
          const offsetSec = sm[1] ? Number(sm[1]) / 1000 : 0;
          for (const part of wText.split(/\s+/).filter(Boolean)) {
            timedTokens.push({ start: start + offsetSec, w: part });
          }
        }

        if (timedTokens.length > 0) {
          for (let i = 0; i < timedTokens.length; i++) {
            const ws = Math.max(start, Math.min(end - 0.05, timedTokens[i].start));
            const nextS = i + 1 < timedTokens.length ? timedTokens[i + 1].start : end;
            const we = Math.max(ws + 0.05, Math.min(end, nextS));
            words.push({ w: timedTokens[i].w, start: ws, end: we });
          }
        } else {
          const parts = text.split(/\s+/).filter(Boolean);
          const wDur = (end - start) / Math.max(parts.length, 1);
          parts.forEach((w, i) => {
            words.push({ w, start: start + i * wDur, end: start + (i + 1) * wDur });
          });
        }
        segments.push({ start, end, text, words });
      }
    }

    if (!segments.length) return null;
    return {
      language: track.languageCode || "und",
      duration: duration || segments[segments.length - 1].end,
      source: "youtube",
      segments,
    };
  } catch (err) {
    if (isShutdownError(err) || workerSignal?.aborted || shuttingDown) {
      throw new ShutdownInterruptedError();
    }
    log.warn("captions", "failed to read YouTube captions", err);
    return null;
  }
}

async function isValidLocalMedia(filePath: string): Promise<boolean> {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 2048) return false;
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
      { timeout: 10000 }
    );
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string }>;
    };
    const streams = parsed?.streams || [];
    const dur = Number(parsed?.format?.duration || 0);
    return streams.length > 0 && (Number.isFinite(dur) ? dur > 0 : true);
  } catch {
    return false;
  }
}

function cleanupPartialVideoFiles(vDir: string): void {
  try {
    const videosRoot = path.resolve(VIDEOS_DIR);
    const resolved = path.resolve(vDir);
    if (!resolved.startsWith(videosRoot + path.sep) || !fs.existsSync(resolved)) return;
    for (const name of fs.readdirSync(resolved)) {
      if (/\.(part|ytdl|temp)$/i.test(name) || /\.part-Frag\d+/i.test(name)) {
        fs.rmSync(path.join(resolved, name), { force: true });
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

function cleanupPartialRenderFiles(renderId: string): void {
  try {
    const rendersRoot = path.resolve(RENDERS_DIR);
    const mp4 = path.resolve(rendersRoot, `${renderId}.mp4`);
    const ass = path.resolve(rendersRoot, `${renderId}.ass`);
    if (mp4.startsWith(rendersRoot + path.sep)) fs.rmSync(mp4, { force: true });
    if (ass.startsWith(rendersRoot + path.sep)) fs.rmSync(ass, { force: true });
  } catch {
    // ignore cleanup errors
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
export function appendLog(
  video: Video | undefined,
  job: Job | undefined,
  step: JobLogEntry["step"],
  text: string,
  level: JobLogEntry["level"] = "info"
): void {
  const clean = String(text || "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
  if (!clean) return;
  const entry: JobLogEntry = { ts: now(), step, level, text: clean };

  transaction(() => {
    if (job) {
      const previous = db.jobs.get(job.id)?.logs ?? [];
      job.logs = [...previous, entry].slice(-MAX_JOB_LOGS);
      job.updated_at = entry.ts;
      db.jobs.update(job);
    }
    if (video) {
      const previous = db.videos.get(video.id)?.logs ?? [];
      video.logs = [...previous, entry].slice(-MAX_JOB_LOGS);
      db.videos.update(video);
    }
  });
}

const activeTranscriptions = new Map<string, { controller: AbortController; skipped: boolean }>();
const jobTranscriptionTelemetry = new Map<
  string,
  { startedAt: number; audioFrac: number; duration: number; phase: "extracting" | "transcribing" }
>();

export function skipTranscription(videoId: string, userId: number): { skipped: boolean; status: string } {
  const video = db.videos.get(videoId);
  if (!video || video.user_id !== userId) throw new Error("video not found");
  return transaction(() => {
    video.options = { ...(video.options || {}), skip_transcription: true };
    const active = activeTranscriptions.get(videoId);
    const job = findEntityJob("analyze", videoId, true);
    if (active) onCommit(() => {
      active.skipped = true;
      active.controller.abort();
    });
    emitStateChange(`video:${videoId}`, ...(job ? [`job:${job.id}`] : []));
    if (job) {
      setJob(job, Math.max(job.progress || 50, 78), "skipping transcription...");
    }
    appendLog(video, job, "transcribe", "Transcription skipped by user", "info");
    return { skipped: true, status: video.status };
  });
}

function buildWhisperInitialPrompt(video?: Video): string {
  if (!video) return "";
  const genericTitles = [/^https?:\/\//i, /^[a-z0-9.-]+\.[a-z]{2,}\//i];
  const rawTitle = String(video.title || "").trim();
  const title = rawTitle && !genericTitles.some((re) => re.test(rawTitle)) ? rawTitle : "";
  const rawAuthor = String(video.author || "").trim();
  const genericAuthors = ["imported from url", "importado por link", "local file", "arquivo local", "link externo", "external link"];
  const author = rawAuthor && !genericAuthors.includes(rawAuthor.toLowerCase()) ? rawAuthor : "";
  return [title, author].filter(Boolean).join(" — ").slice(0, 220);
}

/**
 * Transcribes audio locally with faster-whisper. Never fabricates text:
 * if it fails, returns the reason for display.
 */
async function runWhisper(
  mediaPath: string,
  duration: number,
  job: Job,
  language?: string,
  video?: Video,
  progressRange: [number, number] = [52, 84],
  workerSignal?: AbortSignal
): Promise<{ transcript: Transcript | null; error: string | null; skipped: boolean }> {
  if (workerSignal?.aborted || shuttingDown) {
    throw new ShutdownInterruptedError();
  }
  if (video && db.videos.get(video.id)?.options.skip_transcription) {
    return { transcript: null, error: null, skipped: true };
  }
  if (!(await hasWhisper())) {
    const msg = "faster-whisper is not installed on the server";
    appendLog(video, job, "transcribe", msg, "warn");
    return { transcript: null, error: msg, skipped: false };
  }
  const controller = new AbortController();
  const entry = { controller, skipped: false };
  const onWorkerAbort = () => controller.abort();
  workerSignal?.addEventListener("abort", onWorkerAbort, { once: true });
  if (video?.id) {
    const prev = activeTranscriptions.get(video.id);
    if (prev) prev.controller.abort();
    activeTranscriptions.set(video.id, entry);
  }
  const [rangeStart, rangeEnd] = progressRange;
  let lastEmitMs = 0;
  try {
    const transcript = await transcribeWithWhisper(mediaPath, duration, {
      language,
      initialPrompt: buildWhisperInitialPrompt(video),
      signal: controller.signal,
      onStage: (stage) => {
        if (entry.skipped || workerSignal?.aborted || shuttingDown) return;
        if (stage === "extracting-audio") {
          jobTranscriptionTelemetry.set(job.id, {
            startedAt: now(),
            audioFrac: 0,
            duration: Math.max(10, duration || 60),
            phase: "extracting",
          });
          setJob(job, Math.max(15, rangeStart - 2), "extracting audio");
        } else {
          jobTranscriptionTelemetry.set(job.id, {
            startedAt: now(),
            audioFrac: 0,
            duration: Math.max(10, duration || 60),
            phase: "transcribing",
          });
          setJob(job, rangeStart, "transcribing audio (Whisper)");
        }
      },
      onProgress: (pct, _audioSec, totalSec) => {
        if (entry.skipped || workerSignal?.aborted || shuttingDown) return;
        const prev = jobTranscriptionTelemetry.get(job.id);
        const startedAt = prev?.phase === "transcribing" ? prev.startedAt : now();
        const audioFrac = Math.min(0.995, Math.max(0.01, pct / 100));
        jobTranscriptionTelemetry.set(job.id, {
          startedAt,
          audioFrac,
          duration: totalSec || duration || 60,
          phase: "transcribing",
        });
        const mapped = Math.round(rangeStart + (pct / 100) * Math.max(1, rangeEnd - rangeStart));
        const msNow = Date.now();
        if (mapped > job.progress || msNow - lastEmitMs >= 1500) {
          lastEmitMs = msNow;
          setJob(job, Math.max(job.progress, mapped), `transcribing audio (${Math.round(pct)}%)`);
        }
      },
      onLog: (msg, level) => {
        appendLog(video, job, "transcribe", msg, level || "info");
      },
    });
    return { transcript, error: null, skipped: false };
  } catch (err) {
    if (workerSignal?.aborted || shuttingDown) {
      throw new ShutdownInterruptedError();
    }
    if (entry.skipped || isTranscriptionSkippedError(err) || (video && db.videos.get(video.id)?.options.skip_transcription)) {
      appendLog(video, job, "transcribe", "Whisper transcription cancelled (skipped by user)", "info");
      return { transcript: null, error: null, skipped: true };
    }
    log.error("whisper", `failed to transcribe ${path.basename(mediaPath)}`, err);
    const errMsg = err instanceof Error ? err.message : String(err);
    appendLog(video, job, "transcribe", `faster-whisper failed: ${errMsg}`, "warn");
    return { transcript: null, error: errMsg, skipped: false };
  } finally {
    workerSignal?.removeEventListener("abort", onWorkerAbort);
    jobTranscriptionTelemetry.delete(job.id);
    if (video?.id && activeTranscriptions.get(video.id) === entry) {
      activeTranscriptions.delete(video.id);
    }
  }
}

function setJob(job: Job, progress: number, message: string): void {
  job.progress = Math.max(0, Math.min(100, Math.round(progress)));
  job.message = message;
  job.updated_at = now();
  db.jobs.update(job);
  emitStateChange(...emitKeysForJob(job));
}

export function estimateJobEtaSeconds(
  job: Job | undefined,
  mediaDurationSec: number | null | undefined,
  entityStatus?: string
): number | null {
  if (
    entityStatus === "ready" ||
    entityStatus === "draft" ||
    entityStatus === "completed" ||
    entityStatus === "failed" ||
    entityStatus === "cancelled" ||
    job?.status === "done" ||
    job?.status === "failed"
  ) {
    return 0;
  }
  if (!job) return null;

  const p = Math.max(1, Math.min(99, Number(job.progress || 10)));
  const elapsed = Math.max(0, now() - job.created_at);

  if (job.kind === "render") {
    const clipDur = Math.max(4, Number(mediaDurationSec || 30));
    const baselineTotal = Math.max(6, Math.min(180, Math.round(clipDur * 0.45)));
    if (p >= 22 && elapsed >= 2) {
      const dynamicRem = Math.round((elapsed * (100 - p)) / Math.max(p - 10, 8));
      const staticRem = Math.max(1, Math.round(baselineTotal * ((100 - p) / 100)));
      return Math.max(1, Math.min(180, Math.round(dynamicRem * 0.65 + staticRem * 0.35)));
    }
    return Math.max(1, Math.round(baselineTotal - Math.min(elapsed, baselineTotal - 2)));
  }

  const dur = Math.max(30, Number(mediaDurationSec || 180));
  const trTel = jobTranscriptionTelemetry.get(job.id);
  if (trTel) {
    const trElapsed = Math.max(0, now() - trTel.startedAt);
    const postRem = p >= 90 ? 1 : 5;
    if (trTel.phase === "transcribing" && trTel.audioFrac >= 0.02) {
      const whisperRem = Math.round((trElapsed * (1 - trTel.audioFrac)) / trTel.audioFrac);
      return Math.max(1, Math.min(900, whisperRem + postRem));
    }
    const baselineWhisper = hasWhisperCached() ? Math.min(360, Math.max(12, Math.round(dur * 0.25))) : 8;
    return Math.max(4, Math.min(900, Math.round(baselineWhisper - Math.min(trElapsed, baselineWhisper - 4)) + postRem));
  }

  const dlEst = Math.min(45, Math.max(8, Math.round(dur * 0.08)));
  const trEst = hasWhisperCached() ? Math.min(360, Math.max(12, Math.round(dur * 0.25))) : 8;
  const selEst = 6;
  const baselineTotal = dlEst + trEst + selEst;

  const progressRem = Math.max(1, Math.round(baselineTotal * ((100 - p) / 100)));
  return Math.max(1, Math.min(420, Math.round(Math.max(2, progressRem - Math.min(elapsed * 0.25, progressRem * 0.4)))));
}

export function findLatestVideoJob(videoId: string): Job | undefined {
  return findEntityJob("analyze", videoId);
}

export function findRenderJob(renderId: string): Job | undefined {
  return findEntityJob("render", renderId);
}

export function getVideoProgressInfo(v: Video): {
  progress: number;
  message: string | null;
  job_id: string | null;
  job_status: string | null;
  elapsed_seconds: number;
  estimated_remaining_seconds: number | null;
} {
  const job = findLatestVideoJob(v.id);
  const terminal = v.status === "ready" || v.status === "draft" || v.status === "failed";
  const progress = terminal
    ? v.status === "failed"
      ? (job?.progress ?? 0)
      : 100
    : (job?.progress ?? (v.status === "queued" ? 10 : v.status === "downloading" ? 25 : v.status === "transcribing" ? 55 : 85));
  const message = job?.message ?? (v.status === "ready" ? "ready" : v.status === "draft" ? "draft saved for MCP" : null);
  const elapsed = Math.max(0, (terminal && job ? job.updated_at : now()) - (job?.created_at ?? v.created_at));
  return {
    progress,
    message,
    job_id: job?.id ?? null,
    job_status: job?.status ?? null,
    elapsed_seconds: elapsed,
    estimated_remaining_seconds: estimateJobEtaSeconds(job, v.duration, v.status),
  };
}

export function getRenderProgressInfo(r: {
  id: string;
  status: string;
  duration: number | null;
  created_at: number;
}): {
  progress: number;
  message: string | null;
  job_id: string | null;
  job_status: string | null;
  elapsed_seconds: number;
  estimated_remaining_seconds: number | null;
} {
  const job = findRenderJob(r.id);
  const terminal = r.status === "completed" || r.status === "failed";
  const progress =
    r.status === "completed"
      ? 100
      : r.status === "failed"
        ? (job?.progress ?? 0)
        : (job?.progress ?? (r.status === "processing" ? 35 : 10));
  const message = job?.message ?? (r.status === "completed" ? "ready" : r.status === "failed" ? "failed" : "rendering");
  const elapsed = Math.max(0, (terminal && job ? job.updated_at : now()) - (job?.created_at ?? r.created_at));
  return {
    progress,
    message,
    job_id: job?.id ?? null,
    job_status: job?.status ?? null,
    elapsed_seconds: elapsed,
    estimated_remaining_seconds: estimateJobEtaSeconds(job, r.duration, r.status),
  };
}

export function getJobSnapshot(jobId: string, userId: number, reqOrigin?: string): Record<string, unknown> {
  const job = db.jobs.get(jobId);
  if (!job || job.user_id !== userId) throw new Error("job not found");
  let payload: { video_id?: string; render_id?: string } = {};
  try {
    payload = JSON.parse(job.payload || "{}") as { video_id?: string; render_id?: string };
  } catch {
    // ignore
  }

  let videoSummary: Record<string, unknown> | null = null;
  let renderSummary: Record<string, unknown> | null = null;
  let mediaDur: number | null = null;
  let entityStatus: string | undefined;

  if (payload.video_id) {
    const v = db.videos.get(payload.video_id);
    if (v && v.user_id === userId) {
      mediaDur = v.duration;
      entityStatus = v.status;
      videoSummary = {
        video_id: v.id,
        title: v.title,
        status: v.status,
        analysis_engine: resolveAnalysisEngine(v),
        clips_count: listClips(v.id).length,
        has_real_media: v.has_real_media,
        error: v.error,
        error_detail: v.error_detail ?? null,
        warning: v.warning ?? null,
      };
    }
  }

  if (payload.render_id) {
    const r = db.renders.get(payload.render_id);
    if (r) {
      const c = db.clips.get(r.clip_id);
      mediaDur = r.duration ?? (c ? c.end - c.start : null);
      entityStatus = r.status;
      renderSummary = {
        render_id: r.id,
        clip_id: r.clip_id,
        clip_title: c?.title ?? null,
        status: r.status,
        duration: r.duration,
        size: r.size,
        error: r.error,
        warnings: r.warnings ?? [],
        file_url: r.status === "completed" ? `/api/renders/${r.id}/file` : null,
        public_url: r.status === "completed" ? publicRenderUrl(r.id, reqOrigin) : null,
      };
    }
  }

  const completed =
    job.status === "done" ||
    job.status === "failed" ||
    entityStatus === "ready" ||
    entityStatus === "draft" ||
    entityStatus === "completed" ||
    entityStatus === "failed";
  const elapsed = Math.max(0, (completed ? job.updated_at : now()) - job.created_at);

  return {
    job_id: job.id,
    kind: job.kind,
    status: job.status,
    completed,
    progress: completed && job.status === "done" ? 100 : job.progress,
    message: job.message,
    error: job.error,
    error_detail: job.error_detail ?? null,
    elapsed_seconds: elapsed,
    estimated_remaining_seconds: estimateJobEtaSeconds(job, mediaDur, entityStatus),
    created_at: job.created_at,
    updated_at: job.updated_at,
    ...(videoSummary ? { video: videoSummary } : {}),
    ...(renderSummary ? { render: renderSummary } : {}),
  };
}

export async function waitForVideo(
  videoId: string,
  userId: number,
  opts: {
    timeout_seconds?: number;
    wait_until?: "terminal" | "stage_change";
    onProgressTick?: (snapshot: Record<string, unknown>) => void;
  } = {}
): Promise<Record<string, unknown>> {
  const initialVideo = db.videos.get(videoId);
  if (!initialVideo || initialVideo.user_id !== userId) throw new Error("video not found");

  const startStatus = initialVideo.status;
  const waitUntil = opts.wait_until === "stage_change" ? "stage_change" : "terminal";
  const timeoutSec = Math.max(1, Math.min(60, Number(opts.timeout_seconds ?? 45) || 45));
  const terminalStatuses = new Set(["ready", "draft", "failed"]);

  const buildSnapshot = () => {
    const v = db.videos.get(videoId);
    if (!v) {
      return {
        done: true,
        value: { video_id: videoId, status: "deleted", completed: true, progress: 0 },
      };
    }
    const p = getVideoProgressInfo(v);
    const isTerminal = terminalStatuses.has(v.status);
    const isDone = waitUntil === "stage_change" ? v.status !== startStatus || isTerminal : isTerminal;
    return {
      done: isDone,
      value: {
        video_id: v.id,
        title: v.title,
        author: v.author,
        duration: v.duration,
        status: v.status,
        completed: isTerminal,
        analysis_engine: resolveAnalysisEngine(v),
        ai_label: v.ai_label ?? null,
        clips_count: listClips(v.id).length,
        has_real_media: v.has_real_media,
        error: v.error,
        error_detail: v.error_detail ?? null,
        warning: v.warning ?? null,
        ...p,
      },
    };
  };

  const res = await waitForKeyCondition(`video:${videoId}`, buildSnapshot, timeoutSec, opts.onProgressTick);
  return { ...res.value, timed_out: res.timed_out };
}

export async function waitForJob(
  jobId: string,
  userId: number,
  opts: {
    timeout_seconds?: number;
    reqOrigin?: string;
    onProgressTick?: (snapshot: Record<string, unknown>) => void;
  } = {}
): Promise<Record<string, unknown>> {
  const j = db.jobs.get(jobId);
  if (!j || j.user_id !== userId) throw new Error("job not found");
  const timeoutSec = Math.max(1, Math.min(60, Number(opts.timeout_seconds ?? 45) || 45));

  const res = await waitForKeyCondition(
    `job:${jobId}`,
    () => {
      const snap = getJobSnapshot(jobId, userId, opts.reqOrigin);
      return { done: Boolean(snap.completed), value: snap };
    },
    timeoutSec,
    opts.onProgressTick
  );
  return { ...res.value, timed_out: res.timed_out };
}

const IN_PROGRESS = ["queued", "downloading", "transcribing"];

async function importYouTubeCaptions(
  captions: { url: string; dir: string; userId?: number },
  duration: number,
  job: Job,
  video?: Video,
  workerSignal?: AbortSignal
): Promise<Transcript | null> {
  setJob(job, 48, "fetching YouTube captions");
  appendLog(video, job, "transcribe", "Checking YouTube captions first...", "info");
  const target = video?.options.caption_language;
  const first = await fetchYouTubeTranscript(captions.url, captions.userId, workerSignal, target);
  if (first && (!target || matchesCaptionLanguage(first.language, target))) return first;
  const downloaded = await downloadSubsWithYtDlp(captions.url, captions.dir, duration, captions.userId, workerSignal, target);
  return downloaded ?? first;
}

/**
 * For YouTube URLs, tries YouTube captions first (faster and avoids CPU transcription).
 * Falls back to local Whisper transcription when no YouTube captions are available
 * (or for non-YouTube sources / local uploads).
 */
async function localizeCaptions(video: Video, transcript: Transcript, warning: string | null = null) {
  const target = video.options.caption_language;
  if (!target || !transcript.segments.length || matchesCaptionLanguage(transcript.language, target)) return { transcript, warning };
  let notice = pendingCaptionWarning;
  if (!video.options.caption_translation_mcp && !video.options.save_as_draft) {
    const config = resolveAiConfig(video.user_id);
    notice = "No AI provider is configured. The original subtitles were kept.";
    if (config) {
      try {
        const texts: string[] = [];
        for (let i = 0; i < transcript.segments.length; i += 32) {
          const batch = transcript.segments.slice(i, i + 32).map(s => s.text);
          texts.push(...await translateCaptionBatch(config, target, batch));
        }
        return { transcript: translatedTranscript(transcript, target, texts), warning };
      } catch {
        notice = "The translation API failed. The original subtitles were kept.";
      }
    }
  }
  return { transcript, warning: [warning, notice].filter(Boolean).join(" · ") };
}

async function transcribeMedia(
  mediaPath: string,
  duration: number,
  job: Job,
  captions?: { url: string; dir: string; userId?: number },
  video?: Video,
  workerSignal?: AbortSignal
): Promise<{ transcript: Transcript; warning: string | null }> {
  if (workerSignal?.aborted || shuttingDown) {
    throw new ShutdownInterruptedError();
  }
  if (video && db.videos.get(video.id)?.options.skip_transcription) {
    appendLog(video, job, "transcribe", "Skipping transcription as requested", "info");
    return { transcript: { language: "und", duration, source: "none", segments: [] }, warning: null };
  }

  const isYouTube = Boolean(captions && extractYouTubeId(captions.url));
  if (captions && isYouTube) {
    const yt = await importYouTubeCaptions(captions, duration, job, video, workerSignal);
    if (workerSignal?.aborted || shuttingDown) {
      throw new ShutdownInterruptedError();
    }
    if (video && db.videos.get(video.id)?.options.skip_transcription) {
      appendLog(video, job, "transcribe", "Skipping transcription as requested", "info");
      return { transcript: { language: "und", duration, source: "none", segments: [] }, warning: null };
    }
    if (yt && yt.segments.length > 0) {
      appendLog(
        video,
        job,
        "transcribe",
        `YouTube captions loaded: ${yt.segments.length} segments (lang=${yt.language}) — skipping Whisper`,
        "info"
      );
      setJob(job, video?.options?.save_as_draft ? 94 : 84, "YouTube captions loaded");
      return video ? localizeCaptions(video, yt) : { transcript: yt, warning: null };
    }
    appendLog(video, job, "transcribe", "No YouTube captions available — falling back to local Whisper", "info");
  }

  if (video?.options.caption_language) {
    const embedded = await embeddedCaptions(mediaPath, video.options.caption_language, duration, workerSignal);
    if (embedded) return localizeCaptions(video, embedded);
  }
  const range: [number, number] = video?.options?.save_as_draft ? [52, 96] : [52, 84];
  const w = await runWhisper(mediaPath, duration, job, undefined, video, range, workerSignal);
  if (w.skipped || (video && db.videos.get(video.id)?.options.skip_transcription)) {
    return { transcript: { language: "und", duration, source: "none", segments: [] }, warning: null };
  }
  if (w.transcript) return video ? localizeCaptions(video, w.transcript) : { transcript: w.transcript, warning: null };

  if (workerSignal?.aborted || shuttingDown) {
    throw new ShutdownInterruptedError();
  }
  const warning = `local transcription failed: ${w.error}`;
  if (captions && !isYouTube) {
    setJob(job, 70, "fetching captions");
    appendLog(video, job, "transcribe", "Trying subtitle download fallback...", "warn");
    const subs = await downloadSubsWithYtDlp(captions.url, captions.dir, duration, captions.userId, workerSignal);
    if (workerSignal?.aborted || shuttingDown) {
      throw new ShutdownInterruptedError();
    }
    if (subs && subs.segments.length > 0) {
      appendLog(
        video,
        job,
        "transcribe",
        `Captions loaded: ${subs.segments.length} segments (lang=${subs.language})`,
        "info"
      );
      return video ? localizeCaptions(video, subs, warning) : { transcript: subs, warning };
    }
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

async function tryDownloadDirectMedia(url: string, destPath: string, workerSignal?: AbortSignal): Promise<boolean> {
  if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
  const partPath = `${destPath}.part`;
  try {
    assertSafeExternalUrl(url);
    const headCombo = combineAbortSignals(AbortSignal.timeout(5000), workerSignal);
    const head = await fetch(url, { method: "HEAD", signal: headCombo.signal, redirect: "error" })
      .catch(() => null)
      .finally(() => headCombo.cleanup());
    if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
    const ct = head?.headers.get("content-type") || "";
    const isMediaUrl =
      ct.startsWith("video/") || /\.(mp4|mov|webm|mkv)(\?|$)/i.test(url);
    if (!isMediaUrl) return false;

    const dlCombo = combineAbortSignals(AbortSignal.timeout(30000), workerSignal);
    const res = await fetch(url, { signal: dlCombo.signal, redirect: "error" }).finally(() => dlCombo.cleanup());
    if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
    if (!res.ok) return false;
    const len = Number(res.headers.get("content-length") || 0);
    if (len > 200 * 1024 * 1024) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
    fs.writeFileSync(partPath, buf);
    fs.renameSync(partPath, destPath);
    return true;
  } catch (err) {
    fs.rmSync(partPath, { force: true });
    if (isShutdownError(err) || workerSignal?.aborted || shuttingDown) {
      throw new ShutdownInterruptedError();
    }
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
      // WebVTT and SRT share the same cue structure.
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
    const langMatch = base.match(/\.([a-zA-Z0-9-]+)\.(srv1|vtt|srt)$/i);
    return {
      language: langMatch?.[1].replace(/-orig$/, "") || "und",
      duration: Math.max(fallbackDuration || 0, segments[segments.length - 1].end),
      source: "youtube",
      segments,
    };
  } catch {
    return null;
  }
}

async function embeddedCaptions(media: string, target: string, duration: number, signal?: AbortSignal): Promise<Transcript | null> {
  const dir = fs.mkdtempSync(path.join(path.dirname(media), "embedded-"));
  try {
    const probe = await execFileAsync("ffprobe", ["-v", "error", "-select_streams", "s",
      "-show_entries", "stream=index:stream_tags=language", "-of", "json", media], { timeout: 15000, signal });
    const streams: { index: number; tags?: { language?: string } }[] = JSON.parse(probe.stdout).streams ?? [];
    const candidates = streams.map(stream => {
      let language = "und";
      try { language = Intl.getCanonicalLocales(stream.tags?.language ?? "und")[0]; } catch { /* Missing or invalid tag */ }
      return { index: stream.index, language };
    }).sort((a, b) => Number(matchesCaptionLanguage(b.language, target)) - Number(matchesCaptionLanguage(a.language, target)));
    for (const stream of candidates) {
      const file = path.join(dir, "subs." + stream.language + ".srt");
      try {
        await execFileAsync("ffmpeg", ["-v", "error", "-y", "-i", media, "-map", "0:" + stream.index, file], { timeout: 60000, signal });
        const transcript = parseSubtitleFileToTranscript(file, duration);
        if (transcript) return { ...transcript, source: "embedded" };
      } catch {
        if (signal?.aborted) throw new ShutdownInterruptedError();
        // Image subtitles cannot be converted to text by ffmpeg.
      }
    }
  } catch {
    if (signal?.aborted) throw new ShutdownInterruptedError();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return null;
}

async function downloadSubsWithYtDlp(
  url: string,
  vDir: string,
  fallbackDuration: number,
  userId?: number,
  workerSignal?: AbortSignal,
  target?: string
): Promise<Transcript | null> {
  if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
  if (!(await hasYtDlp())) return null;
  assertSafeExternalUrl(url);

  const pot = await checkPotProvider();
  const potUrl = pot.available ? pot.url : undefined;
  const hasCookies = Boolean(getUserCookiesFilePath(userId));
  const isYouTube = /(?:youtube\.com|youtu\.be)/i.test(url);
  const strategies: Array<{ useCookies: boolean; extractorArgs?: string; potUrl?: string; ipv4?: boolean }> = potUrl
    ? [{ useCookies: false, potUrl }]
    : [{ useCookies: true }];
  if (isYouTube) {
    if (potUrl) {
      strategies.push({
        useCookies: false,
        potUrl,
        ipv4: true,
        extractorArgs: "youtube:player_client=mweb,tv_simply,web_safari",
      });
    }
    if (hasCookies) {
      if (potUrl) strategies.push({ useCookies: true, potUrl, ipv4: true });
      strategies.push({
        useCookies: true,
        potUrl,
        ipv4: true,
        extractorArgs: "youtube:player_client=mweb,tv,web_safari,web",
      });
    }
    strategies.push({ useCookies: false, potUrl, ipv4: true, extractorArgs: "youtube:player_client=android_vr,tv_simply,web" });
  }

  const subtitleDir = fs.mkdtempSync(path.join(vDir, "captions-"));
  const cleanupSubs = () => {
    try {
      for (const f of fs.readdirSync(subtitleDir)) {
        if (f.startsWith("subs.")) fs.rmSync(path.join(subtitleDir, f), { force: true });
      }
    } catch {
      // ignore cleanup errors
    }
  };

  try {
    const outTpl = path.join(subtitleDir, "subs.%(ext)s");
    for (const strat of strategies) {
      if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
      cleanupSubs();
      try {
        await execFileAsync(
          "yt-dlp",
          [
            "--skip-download",
            "--write-auto-subs",
            "--write-subs",
            "--sub-langs",
            target ? target + "," + target + "-.*,.*-orig" : isYouTube ? ".*-orig,pt,pt-BR,pt-PT,en,en-US,en-GB,es,es-419,es-ES,es-MX" : "pt.*,en.*,es.*",
            "--sub-format",
            "srv1/vtt/srt",
            ...buildYtDlpBaseArgs(userId, {
              useCookies: strat.useCookies,
              extractorArgs: strat.extractorArgs,
              potUrl: strat.potUrl,
              ipv4: strat.ipv4,
            }),
            "-o",
            outTpl,
            url,
          ],
          { timeout: 30000, maxBuffer: 5 * 1024 * 1024, signal: workerSignal }
        );
      } catch (err) {
        if (workerSignal?.aborted || shuttingDown || (err instanceof Error && err.name === "AbortError")) {
          throw new ShutdownInterruptedError();
        }
        log.warn("captions", "yt-dlp failed to download captions", lastLine((err as { stderr?: string }).stderr || "") || err);
      }
      // yt-dlp may write a valid track before a later track fails.
      const files = fs
        .readdirSync(subtitleDir)
        .filter((f) => /^subs\..+\.(srv1|vtt|srt)$/i.test(f))
        .sort((a, b) => {
          const rank = (name: string) => (name.includes(".pt") ? 0 : name.includes(".en") ? 1 : 2);
          const original = (name: string) => /-orig\.[^.]+$/.test(name);
          const preferred = (name: string) => matchesCaptionLanguage(name.split(".")[1], target);
          return Number(preferred(b)) - Number(preferred(a)) || rank(a) - rank(b) || Number(original(b)) - Number(original(a));
        });
      for (const f of files) {
        const tr = parseSubtitleFileToTranscript(path.join(subtitleDir, f), fallbackDuration);
        if (tr && tr.segments.length > 0) return tr;
      }
    }
    return null;
  } finally {
    fs.rmSync(subtitleDir, { recursive: true, force: true });
  }
}

class DownloadMediaError extends Error {
  detail: string;
  constructor(summary: string, detail: string) {
    super(summary);
    this.name = "DownloadMediaError";
    this.detail = detail;
  }
}

export function translateDownloadError(raw: string): string {
  const txt = String(raw || "").replace(/\s+/g, " ").trim();
  if (!txt) return "Could not download video: unknown error.";
  if (/Private video|This video is private/i.test(txt)) {
    return "Private video — cannot download without authorized access.";
  }
  if (/members-only|Join this channel/i.test(txt)) {
    return "Members-only video — configure cookies.txt from an account with access.";
  }
  if (/Sign in to confirm your age|age-restricted|confirm your age/i.test(txt)) {
    return "Age-restricted video — configure cookies.txt in Settings > YouTube Cookies.";
  }
  if (/Sign in to confirm|not a bot|Use --cookies/i.test(txt)) {
    return "YouTube required sign-in/anti-bot verification — configure or update your cookies.txt in Settings.";
  }
  if (/not available in your country|unavailable in your country|geo-restricted|blocked it in your country/i.test(txt)) {
    return "Video is blocked in the server region.";
  }
  if (/HTTP Error 404|404: Not Found/i.test(txt)) {
    return "Video not found (HTTP 404). Check that the URL is valid.";
  }
  if (/Video unavailable|This video is unavailable|has been removed|terminated/i.test(txt)) {
    return "Video is unavailable or was removed on the source platform.";
  }
  if (/HTTP Error 403|Forbidden/i.test(txt)) {
    return "Access denied while downloading video (HTTP 403) — try updating your cookies.txt.";
  }
  if (/HTTP Error 429|Too Many Requests/i.test(txt)) {
    return "Rate limit exceeded on source platform (HTTP 429); try again shortly.";
  }
  if (/Unsupported URL/i.test(txt)) {
    return "Unsupported URL for direct download.";
  }
  if (/max-filesize|File is larger/i.test(txt)) {
    return "Video exceeds the maximum download file size allowed on the server.";
  }
  return `Could not download video: ${txt.slice(0, 240)}`;
}

export function validateAndSanitizeAnalysisOptions(
  raw: Record<string, unknown>,
  base: AnalysisOptions = {}
): AnalysisOptions {
  const out: AnalysisOptions = { smart_framing: "off", ...base };

  if (raw.caption_language) {
    const tag = String(raw.caption_language).toLowerCase();
    if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(tag)) throw new Error("Invalid caption language");
    out.caption_language = tag;
  }
  if (raw.caption_translation_mcp === true) out.caption_translation_mcp = true;

  if (raw.selection !== undefined && raw.selection !== null) {
    const sel = String(raw.selection);
    if (sel !== "manual" && sel !== "ai") {
      throw new Error(`invalid selection: "${sel}" (use "manual" or "ai")`);
    }
    if (raw.save_as_draft !== undefined && raw.save_as_draft !== null) {
      const wantDraft = Boolean(raw.save_as_draft);
      if ((sel === "ai" && wantDraft) || (sel === "manual" && !wantDraft)) {
        throw new Error("conflicting parameters: do not combine selection with an opposite save_as_draft");
      }
    }
    out.save_as_draft = sel === "manual";
  } else if (raw.save_as_draft !== undefined && raw.save_as_draft !== null) {
    out.save_as_draft = Boolean(raw.save_as_draft);
  }

  if (raw.skip_transcription !== undefined && raw.skip_transcription !== null) {
    out.skip_transcription = Boolean(raw.skip_transcription);
  }

  if (raw.focus !== undefined && raw.focus !== null) {
    const focus = String(raw.focus);
    if (!["viral", "humor", "podcast", "dicas", "polemicas", "custom"].includes(focus)) {
      throw new Error(`invalid focus: "${focus}" (use viral, humor, podcast, dicas, polemicas, or custom)`);
    }
    out.focus = focus;
  }

  if (raw.custom_prompt !== undefined && raw.custom_prompt !== null) {
    out.custom_prompt = String(raw.custom_prompt).slice(0, 600);
  }

  if (raw.trim_start !== undefined && raw.trim_start !== null) {
    const ts = Number(raw.trim_start);
    if (!Number.isFinite(ts) || ts < 0) {
      throw new Error("trim_start cannot be negative");
    }
    out.trim_start = ts;
  }

  if (raw.trim_end !== undefined && raw.trim_end !== null) {
    const te = Number(raw.trim_end);
    const ts = out.trim_start ?? 0;
    if (!Number.isFinite(te) || te <= ts) {
      throw new Error(`trim_end (${te}s) must be greater than trim_start (${ts}s)`);
    }
    out.trim_end = te;
  }

  if (raw.min_len !== undefined && raw.min_len !== null) {
    const ml = Number(raw.min_len);
    if (!Number.isFinite(ml) || ml < 5 || ml > 600) {
      throw new Error(`invalid parameter: min_len must be between 5 and 600 seconds (got: ${raw.min_len})`);
    }
    out.min_len = ml;
  }

  if (raw.max_len !== undefined && raw.max_len !== null) {
    const mx = Number(raw.max_len);
    if (!Number.isFinite(mx) || mx < 5 || mx > 600) {
      throw new Error(`invalid parameter: max_len must be between 5 and 600 seconds (got: ${raw.max_len})`);
    }
    out.max_len = mx;
  }

  const effMin = out.min_len ?? 20;
  const effMax = out.max_len ?? 90;
  if (effMin > effMax) {
    throw new Error(`invalid parameters: min_len (${effMin}s) cannot be greater than max_len (${effMax}s)`);
  }

  if (raw.max_clips !== undefined && raw.max_clips !== null) {
    const mc = Number(raw.max_clips);
    if (!Number.isFinite(mc) || !Number.isInteger(mc) || mc < 1 || mc > 20) {
      throw new Error(`invalid parameter: max_clips must be an integer between 1 and 20 (got: ${raw.max_clips})`);
    }
    out.max_clips = mc;
  }

  const renderOpts = sanitizeClipOptions(raw, out);
  Object.assign(out, renderOpts);
  return out;
}

async function downloadMediaWithYtDlp(
  url: string,
  destPath: string,
  userId?: number,
  onLog?: (text: string, level?: "info" | "warn") => void,
  workerSignal?: AbortSignal
): Promise<{ ok: boolean; error?: string; errorDetail?: string }> {
  if (workerSignal?.aborted || shuttingDown) {
    throw new ShutdownInterruptedError();
  }
  if (!(await hasYtDlp())) {
    return {
      ok: false,
      error: "yt-dlp is not installed on the server",
      errorDetail: "yt-dlp binary not found in PATH",
    };
  }
  assertSafeExternalUrl(url);

  const formatSelector =
    "bv*[height<=1080][ext=mp4]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b";
  const maxFileSize = process.env.CUTSO_MAX_DOWNLOAD_SIZE || "1500M";
  const pot = await checkPotProvider();
  const potUrl = pot.available ? pot.url : undefined;
  const hasCookies = Boolean(getUserCookiesFilePath(userId));
  const isYouTube = /(?:youtube\.com|youtu\.be)/i.test(url);

  const strategies: Array<{
    useCookies: boolean;
    extractorArgs?: string;
    potUrl?: string;
    ipv4?: boolean;
    label: string;
  }> = potUrl
    ? [{ useCookies: false, potUrl, label: "pot-token" }]
    : [{ useCookies: true, label: "default" }];

  if (isYouTube) {
    if (potUrl) {
      strategies.push({
        useCookies: false,
        potUrl,
        ipv4: true,
        extractorArgs: "youtube:player_client=mweb,tv_simply,web_safari",
        label: "pot-mweb-ipv4",
      });
    }
    if (potUrl && hasCookies) {
      strategies.push({ useCookies: true, potUrl, ipv4: true, label: "cookies-fallback" });
    }
    if (hasCookies) {
      strategies.push({
        useCookies: true,
        potUrl,
        ipv4: true,
        extractorArgs: "youtube:player_client=mweb,tv,web_safari,web",
        label: "youtube-cookies-fallback",
      });
    }
    strategies.push({
      useCookies: false,
      potUrl,
      ipv4: true,
      extractorArgs: "youtube:player_client=android_vr,tv_simply,web",
      label: "youtube-android_vr-fallback",
    });
  }

  let lastReason = "unknown error";
  let lastRawDetail = "";
  for (let i = 0; i < strategies.length; i++) {
    if (workerSignal?.aborted || shuttingDown) {
      cleanupPartialVideoFiles(path.dirname(destPath));
      throw new ShutdownInterruptedError();
    }
    const strat = strategies[i];
    const usingCookies = strat.useCookies && hasCookies;
    onLog?.(
      `yt-dlp: starting download (${strat.label}, <=1080p, max ${maxFileSize}, pot=${strat.potUrl ? "yes" : "no"}, cookies=${usingCookies ? "yes" : "no"}${strat.ipv4 ? ", ipv4" : ""})`
    );
    try {
      fs.rmSync(destPath, { force: true });
      cleanupPartialVideoFiles(path.dirname(destPath));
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
            potUrl: strat.potUrl,
            ipv4: strat.ipv4,
            verbose: Boolean(strat.potUrl),
          }),
          "-o",
          destPath,
          url,
        ],
        { timeout: 600_000, maxBuffer: 10 * 1024 * 1024, signal: workerSignal }
      );
      if (fs.existsSync(destPath) && fs.statSync(destPath).size > 1024) {
        const sizeMb = (fs.statSync(destPath).size / 1_048_576).toFixed(1);
        onLog?.(`yt-dlp: downloaded ${sizeMb} MB (${strat.label})`);
        return { ok: true };
      }
      lastReason = `yt-dlp (${strat.label}) finished without producing an output file`;
      lastRawDetail = lastReason;
      onLog?.(lastReason, "warn");
    } catch (err) {
      if (workerSignal?.aborted || shuttingDown || (err instanceof Error && err.name === "AbortError")) {
        fs.rmSync(destPath, { force: true });
        cleanupPartialVideoFiles(path.dirname(destPath));
        throw new ShutdownInterruptedError();
      }
      const stderr = (err as { stderr?: string }).stderr || "";
      const potDebug = stderr
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => /\[pot[:\]]|PO Token Providers:|bgutil/i.test(l))
        .slice(0, 4)
        .join(" | ");
      if (potDebug) {
        onLog?.(`yt-dlp (${strat.label}) [pot]: ${potDebug}`, "info");
      }
      lastReason = lastLine(stderr) || (err instanceof Error ? err.message : String(err));
      lastRawDetail = stderr ? stderr.trim().slice(-800) : lastReason;
      log.warn("download", `yt-dlp (${strat.label}) failed for ${url}`, lastReason);
      onLog?.(`yt-dlp (${strat.label}) failed: ${lastReason}`, "warn");

      const shouldRetry =
        /Requested format is not available|HTTP Error 403|Sign in to confirm|not a bot|player response|age[- ]restricted|confirm your age|members[- ]only|login required|authentication required/i.test(
          lastReason + "\n" + stderr
        );
      if (!shouldRetry) break;
      if (i + 1 < strategies.length) {
        onLog?.(`yt-dlp: retrying with ${strategies[i + 1].label}...`);
      }
    }
  }

  return {
    ok: false,
    error: translateDownloadError(lastRawDetail || lastReason),
    errorDetail: (lastRawDetail || lastReason).slice(0, 800),
  };
}

export function addVideoUrl(
  url: string,
  userId: number,
  options: AnalysisOptions = {},
  preloadedMeta?: Partial<MediaProbe>
): { video_id: string; job_id: string } {
  assertAcceptingNewJobs();
  ensureDirs();
  const validatedOptions = validateAndSanitizeAnalysisOptions(options as Record<string, unknown>);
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
    author: preloadedMeta?.author || "Imported from URL",
    duration: preloadedMeta?.duration || 180,
    resolution: preloadedMeta?.resolution || null,
    thumbnail_url: preloadedMeta?.thumbnail_url || null,
    thumbnail_path: null,
    path: null,
    has_real_media: false,
    options: validatedOptions,
    status: "queued",
    analysis_engine: "pending",
    error: null,
    error_detail: null,
    logs: [],
    active_job_id: jid,
    pending_action: "analyze_url",
    resume_stage: "downloading",
    created_at: ts,
  };
  const job: Job = {
    id: jid,
    kind: "analyze",
    payload: JSON.stringify({ video_id: vid }),
    user_id: userId,
    status: "queued",
    progress: 10,
    message: "preparing download",
    error: null,
    error_detail: null,
    logs: [],
    created_at: ts,
    updated_at: ts,
  };
  transaction(() => {
    db.videos.set(vid, video);
    db.jobs.set(jid, job);
    appendLog(
      video,
      job,
      "probe",
      `Queued link analysis (${validatedOptions.save_as_draft ? "mode=MCP draft" : `focus=${validatedOptions.focus || "viral"}`})`,
      "info"
    );
  });

  enqueueVideoTask(vid, jid, (sig) => processAnalyzeUrlJob(vid, jid, sig));
  return { video_id: vid, job_id: jid };
}

export async function addVideoFile(
  filePath: string,
  title: string,
  userId: number,
  options: AnalysisOptions = {}
): Promise<{ video_id: string; job_id: string }> {
  assertAcceptingNewJobs();
  ensureDirs();
  const validatedOptions = validateAndSanitizeAnalysisOptions(options as Record<string, unknown>);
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
    title: title || "Uploaded video",
    author: "Local file",
    duration: media.duration,
    resolution: media.resolution,
    thumbnail_url: null,
    thumbnail_path: hasThumb ? thumbPath : null,
    path: dest,
    has_real_media: true,
    options: validatedOptions,
    status: "queued",
    analysis_engine: "pending",
    error: null,
    error_detail: null,
    logs: [],
    active_job_id: jid,
    pending_action: "analyze_file",
    resume_stage: "transcribing",
    created_at: ts,
  };
  const job: Job = {
    id: jid,
    kind: "analyze",
    payload: JSON.stringify({ video_id: vid }),
    user_id: userId,
    status: "queued",
    progress: 20,
    message: "preparing transcription",
    error: null,
    error_detail: null,
    logs: [],
    created_at: ts,
    updated_at: ts,
  };
  transaction(() => {
    db.videos.set(vid, video);
    db.jobs.set(jid, job);
    appendLog(
      video,
      job,
      "download",
      `Uploaded local file (${sizeMb} MB, ${media.resolution || "unknown"}, ${Math.round(media.duration)}s)`,
      "info"
    );
  });

  enqueueVideoTask(vid, jid, (sig) => processAnalyzeFileJob(vid, jid, sig));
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

function clearVideoCheckpoint(video: Video): void {
  video.active_job_id = null;
  video.pending_action = null;
  video.resume_stage = null;
  video.previous_status = null;
  video.transcribe_language = null;
}

function pauseVideoForShutdown(video: Video, job: Job): void {
  cleanupPartialVideoFiles(path.join(VIDEOS_DIR, video.id));
  if (video.status === "queued" && video.resume_stage) {
    video.status = video.resume_stage;
  }
  job.status = "queued";
  job.message = "paused for server update; will resume on startup";
  job.error = null;
  job.error_detail = null;
  job.updated_at = now();
  appendLog(
    video,
    job,
    "probe",
    `Server updating — checkpoint saved (${video.resume_stage || video.status}); will resume automatically on startup`,
    "warn"
  );
  emitStateChange(`video:${video.id}`, `job:${job.id}`);
}

async function finishAnalysis(video: Video, job: Job, workerSignal?: AbortSignal): Promise<void> {
  if (workerSignal?.aborted || shuttingDown) {
    throw new ShutdownInterruptedError();
  }
  if (video.options.save_as_draft) {
    video.status = "draft";
    video.analysis_engine = "pending";
    video.error = null;
    video.error_detail = null;
    clearVideoCheckpoint(video);
    job.status = "done";
    job.progress = 100;
    job.message = "draft saved for MCP";
    job.updated_at = now();
    appendLog(video, job, "done", "Saved as MCP draft — ready for AI tools via MCP", "info");
    emitStateChange(`video:${video.id}`, `job:${job.id}`);
    return;
  }

  video.status = "selecting";
  video.resume_stage = "selecting";
  const aiCfg = resolveAiConfig(video.user_id);
  transaction(() => {
    db.videos.update(video);
    setJob(
      job,
      85,
      aiCfg ? `selecting clips with ${aiCfg.provider_name}` : "selecting best clips"
    );
  });
  const res = await generateClipsForVideo(video.id, video.options, undefined, (msg, level) => {
    appendLog(video, job, "select", msg, level || "info");
  });

  video.status = "ready";
  video.analysis_engine = res.engine;
  video.error = null;
  video.error_detail = null;
  clearVideoCheckpoint(video);
  job.status = "done";
  job.progress = 100;
  job.message = "ready";
  job.updated_at = now();
  appendLog(
    video,
    job,
    "done",
    `Done (${res.engine}): ${res.clips.length} clips ready`,
    "info"
  );
  emitStateChange(`video:${video.id}`, `job:${job.id}`);
}

function failAnalysis(video: Video, job: Job, err: unknown): void {
  const summary = err instanceof Error ? err.message.slice(0, 500) : "analysis failed";
  const detail =
    err instanceof DownloadMediaError
      ? err.detail.slice(0, 800)
      : err instanceof Error
        ? err.message.slice(0, 800)
        : String(err).slice(0, 800);
  video.status = "failed";
  video.error = summary;
  video.error_detail = detail;
  clearVideoCheckpoint(video);
  job.status = "failed";
  job.error = summary;
  job.error_detail = detail;
  job.updated_at = now();
  log.error("analyze", `video ${video.id} failed`, err);
  appendLog(video, job, "error", detail && detail !== summary ? `${summary} [${detail}]` : summary, "error");
  emitStateChange(`video:${video.id}`, `job:${job.id}`);
}

async function processAnalyzeUrlJob(videoId: string, jobId: string, workerSignal?: AbortSignal): Promise<void> {
  const video = db.videos.get(videoId);
  const job = db.jobs.get(jobId);
  if (!video || !job) return;

  try {
    if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
    const vDir = path.join(VIDEOS_DIR, videoId);
    fs.mkdirSync(vDir, { recursive: true });
    const thumbPath = path.join(vDir, "thumb.jpg");
    const directPath = path.join(vDir, "source.mp4");
    const url = video.source_url || "";

    job.status = "running";

    // Stage 1: Download / verify local media (skipped cleanly if checkpoint already has valid media)
    let mediaReady = Boolean(video.has_real_media && video.path && (await isValidLocalMedia(video.path)));
    if (mediaReady && video.path) {
      video.resume_stage = video.resume_stage === "selecting" ? "selecting" : "transcribing";
      appendLog(video, job, "download", "Checkpoint hit: verified local media already exists on disk — skipping download", "info");
    } else {
      cleanupPartialVideoFiles(vDir);
      video.has_real_media = false;
      video.path = null;
      video.resume_stage = "downloading";
      video.status = "downloading";
      transaction(() => {
        db.videos.update(video);
        setJob(job, 15, "preparing download");
      });
      const [potProbe, hasCookies] = await Promise.all([
        checkPotProvider(),
        Promise.resolve(Boolean(getUserCookiesFilePath(video.user_id))),
      ]);
      appendLog(
        video,
        job,
        "probe",
        `Probing metadata for URL (pot=${potProbe.available ? "active" : "off"}, cookies=${hasCookies ? "fallback" : "none"})...`,
        "info"
      );

      if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
      const meta = await probeUrlMetadata(url, video.user_id);
      if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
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
        "info"
      );

      if (await downloadThumbnail(video.thumbnail_url, thumbPath)) {
        video.thumbnail_path = thumbPath;
      }

      setJob(job, 25, "downloading video");
      let downloaded = await tryDownloadDirectMedia(url, directPath, workerSignal);
      if (downloaded) {
        const sizeMb = (fs.statSync(directPath).size / 1_048_576).toFixed(1);
        appendLog(video, job, "download", `Direct media file downloaded (${sizeMb} MB)`, "info");
      }
      let downloadError: string | undefined;
      let downloadDetail: string | undefined;
      if (!downloaded) {
        const dl = await downloadMediaWithYtDlp(
          url,
          directPath,
          video.user_id,
          (msg, level) => {
            appendLog(video, job, "download", msg, level || "info");
          },
          workerSignal
        );
        downloaded = dl.ok;
        downloadError = dl.error;
        downloadDetail = dl.errorDetail;
      }
      if (!downloaded) {
        throw new DownloadMediaError(
          downloadError || "could not download video: unknown error",
          downloadDetail || downloadError || "unknown download error"
        );
      }

      const localInfo = await probeLocalMedia(directPath);
      video.path = directPath;
      video.has_real_media = true;
      video.duration = localInfo.duration;
      video.resolution = localInfo.resolution;
      video.resume_stage = "transcribing";
      video.status = "transcribing";
      appendLog(
        video,
        job,
        "download",
        `Media verified with ffprobe: ${localInfo.resolution || "unknown"} · ${Math.round(localInfo.duration)}s`,
        "info"
      );
      if (await extractThumbnail(directPath, thumbPath, localInfo.duration)) {
        video.thumbnail_path = thumbPath;
      }
      db.videos.update(video);
      mediaReady = true;
    }

    if (!mediaReady || !video.path) {
      throw new Error("video media unavailable after download");
    }

    // Stage 2: Transcribe (skipped if transcript checkpoint already saved on disk)
    const hasSavedTranscript = db.transcripts.has(videoId);
    if (video.resume_stage === "selecting" && hasSavedTranscript) {
      appendLog(video, job, "transcribe", "Checkpoint hit: transcript already saved on disk — skipping Whisper", "info");
    } else {
      video.status = "transcribing";
      video.resume_stage = "transcribing";
      transaction(() => {
        db.videos.update(video);
        setJob(job, 50, "extracting audio");
      });
      appendLog(video, job, "transcribe", "Starting audio extraction & transcription...", "info");
      const { transcript, warning } = await transcribeMedia(
        video.path,
        video.duration || 60,
        job,
        url
          ? {
              url,
              dir: vDir,
              userId: video.user_id,
            }
          : undefined,
        video,
        workerSignal
      );
      transaction(() => {
        db.transcripts.set(videoId, transcript);
        video.warning = warning;
        video.resume_stage = "selecting";
        db.videos.update(video);
      });
    }

    // Stage 3: Clip selection or MCP draft completion
    await finishAnalysis(video, job, workerSignal);
  } catch (err) {
    if (isShutdownError(err) || workerSignal?.aborted || shuttingDown) {
      pauseVideoForShutdown(video, job);
      return;
    }
    failAnalysis(video, job, err);
  }
}

async function processAnalyzeFileJob(videoId: string, jobId: string, workerSignal?: AbortSignal): Promise<void> {
  const video = db.videos.get(videoId);
  const job = db.jobs.get(jobId);
  if (!video || !job) return;

  try {
    if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
    if (!video.path || !fs.existsSync(video.path)) {
      throw new Error("video file not found on server");
    }

    job.status = "running";
    const hasSavedTranscript = db.transcripts.has(videoId);
    if (video.resume_stage === "selecting" && hasSavedTranscript) {
      appendLog(video, job, "transcribe", "Checkpoint hit: transcript already saved on disk — skipping Whisper", "info");
    } else {
      video.status = "transcribing";
      video.resume_stage = "transcribing";
      transaction(() => {
        db.videos.update(video);
        setJob(job, 45, "extracting audio");
      });
      appendLog(video, job, "transcribe", "Starting audio extraction & transcription...", "info");

      const { transcript, warning } = await transcribeMedia(
        video.path,
        video.duration || 60,
        job,
        undefined,
        video,
        workerSignal
      );
      transaction(() => {
        db.transcripts.set(videoId, transcript);
        video.warning = warning;
        video.resume_stage = "selecting";
        db.videos.update(video);
      });
    }

    await finishAnalysis(video, job, workerSignal);
  } catch (err) {
    if (isShutdownError(err) || workerSignal?.aborted || shuttingDown) {
      pauseVideoForShutdown(video, job);
      return;
    }
    failAnalysis(video, job, err);
  }
}

/** Language accepted by Whisper: "auto" or a code like pt, en, es (pt-BR becomes pt). */
function normalizeLanguage(raw?: string): string | undefined {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v || v === "auto") return undefined;
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(v)) {
    throw new Error(`invalid language: "${raw}" (use auto, pt, en, es...)`);
  }
  return v.split("-")[0];
}

/** Re-runs transcription for an already downloaded video. */
export function startTranscription(
  videoId: string,
  userId: number,
  opts: { language?: string } = {}
): { job_id: string } {
  assertAcceptingNewJobs();
  const video = db.videos.get(videoId);
  if (!video || video.user_id !== userId) throw new Error("video not found");
  if (!video.path || !fs.existsSync(video.path)) {
    throw new Error("video file is not available on the server; import the video again");
  }
  if ([...IN_PROGRESS, "selecting"].includes(video.status)) {
    throw new Error(`video is still being processed (status: ${video.status})`);
  }
  const language = normalizeLanguage(opts.language);

  const jid = newId();
  const ts = now();
  video.previous_status = video.status;
  video.pending_action = "transcribe";
  video.resume_stage = "transcribing";
  video.transcribe_language = language ?? null;
  video.active_job_id = jid;
  video.status = "transcribing";

  const job: Job = {
    id: jid,
    kind: "analyze",
    payload: JSON.stringify({ video_id: videoId }),
    user_id: userId,
    status: "queued",
    progress: 10,
    message: "preparing transcription",
    error: null,
    logs: [],
    created_at: ts,
    updated_at: ts,
  };
  transaction(() => {
    db.jobs.set(jid, job);
    appendLog(
      video,
      job,
      "transcribe",
      `Queued re-transcription (language=${language || "auto"})`,
      "info"
    );
  });
  enqueueVideoTask(videoId, jid, (sig) => processTranscribeJob(videoId, jid, language, sig));
  return { job_id: jid };
}

async function processTranscribeJob(
  videoId: string,
  jobId: string,
  language?: string,
  workerSignal?: AbortSignal
): Promise<void> {
  const video = db.videos.get(videoId);
  const job = db.jobs.get(jobId);
  if (!video || !job || !video.path) return;

  const previousStatus =
    video.previous_status && video.previous_status !== "transcribing"
      ? video.previous_status
      : listClips(videoId).length > 0
        ? "ready"
        : "draft";
  let pausedForShutdown = false;

  video.options = { ...(video.options || {}), skip_transcription: false };
  video.status = "transcribing";
  video.pending_action = "transcribe";
  video.resume_stage = "transcribing";
  video.previous_status = previousStatus;
  video.active_job_id = jobId;
  job.status = "running";
  transaction(() => {
    db.videos.update(video);
    setJob(job, 40, "extracting audio");
  });

  try {
    const preferredLanguage = language ?? video.transcribe_language ?? undefined;
    const sourceUrl = video.source_url;
    const online = !preferredLanguage && sourceUrl && extractYouTubeId(sourceUrl)
      ? await importYouTubeCaptions(
          { url: sourceUrl, dir: path.dirname(video.path), userId: video.user_id },
          video.duration || 60, job, video, workerSignal
        )
      : null;
    const captions = online ?? (!preferredLanguage && video.options.caption_language
      ? await embeddedCaptions(video.path, video.options.caption_language, video.duration || 60, workerSignal) : null);
    const skipped = () => db.videos.get(video.id)?.options.skip_transcription;
    // Keep explicit language requests on Whisper and avoid replacing an existing
    // transcript if recovering captions and transcription both fail.
    const w = captions || skipped()
      ? null
      : await runWhisper(video.path, video.duration || 60, job, preferredLanguage, video, [45, 96], workerSignal);
    if (w?.skipped || skipped()) {
      video.status = previousStatus;
      clearVideoCheckpoint(video);
      job.status = "done";
      job.progress = 100;
      job.message = "transcription skipped";
      job.updated_at = now();
      appendLog(video, job, "done", "Re-transcription skipped by user", "info");
      return;
    }
    const source = captions ?? w?.transcript;
    if (!source) throw new Error(w?.error || "transcription failed");
    const { transcript, warning } = await localizeCaptions(video, source);
    transaction(() => {
      db.transcripts.set(videoId, transcript);
      video.warning = warning;
      video.status = previousStatus;
      clearVideoCheckpoint(video);
      job.status = "done";
      job.progress = 100;
      job.message = "ready";
      job.updated_at = now();
      appendLog(
        video,
        job,
        "done",
        `Re-transcription complete (${transcript.segments.length} segments, lang=${transcript.language}, source=${transcript.source})`,
        "info"
      );
    });
  } catch (err) {
    if (isShutdownError(err) || workerSignal?.aborted || shuttingDown) {
      pausedForShutdown = true;
      video.status = "transcribing";
      video.pending_action = "transcribe";
      video.resume_stage = "transcribing";
      video.previous_status = previousStatus;
      pauseVideoForShutdown(video, job);
      return;
    }
    video.status = previousStatus; // keep existing clips and metadata intact
    clearVideoCheckpoint(video);
    const errMsg = err instanceof Error ? err.message : String(err);
    video.warning = `local transcription failed: ${errMsg}`;
    job.status = "failed";
    job.error = video.warning;
    job.error_detail = errMsg.slice(0, 800);
    job.updated_at = now();
    appendLog(video, job, "error", video.warning, "error");
  } finally {
    if (!pausedForShutdown && video.status === "transcribing") {
      video.status = previousStatus;
      clearVideoCheckpoint(video);
    }
    db.videos.update(video);
    emitStateChange(`video:${videoId}`, `job:${jobId}`);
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
  const rawMin = Math.max(5, Number(opts.min_len ?? 20));
  const rawMax = Math.max(5, Number(opts.max_len ?? 60));
  const minLen = Math.min(rawMin, rawMax);
  const maxLen = Math.max(rawMin, rawMax);
  const targetLen = Math.max(5, Math.min(maxLen, span));
  const maxClips = Math.min(20, Math.max(1, Number(opts.max_clips ?? 8)));

  const out: SelectedClip[] = [];
  let cursor = start;
  let idx = 1;
  while (cursor + 5 <= endCap && out.length < maxClips) {
    let segEnd = Math.min(endCap, cursor + targetLen);
    const segLen = segEnd - cursor;
    if (segLen < 5) break;
    if (segLen < minLen && out.length > 0) {
      const prev = out[out.length - 1];
      if (segEnd - prev.start <= maxLen) {
        prev.end = Math.round(segEnd * 100) / 100;
        prev.description = `Clip from ${Math.round(prev.start)}s to ${Math.round(prev.end)}s`;
        break;
      }
      if (segLen < Math.max(5, minLen * 0.5)) break;
    }
    out.push({
      start: Math.round(cursor * 100) / 100,
      end: Math.round(segEnd * 100) / 100,
      score: 7.0,
      title: `Clip ${idx}`,
      description: `Clip from ${Math.round(cursor)}s to ${Math.round(segEnd)}s`,
      hashtags: ["#cutso", "#shorts", "#reels"],
      reason: "automatic split without transcript (adjust timestamps or generate via AI/MCP)",
    });
    cursor = segEnd;
    idx++;
  }
  return out;
}

export function getClipDurationWarnings(clips: Clip[], video: Video): string[] {
  const rawMin = typeof video.options?.min_len === "number" ? video.options.min_len : null;
  const rawMax = typeof video.options?.max_len === "number" ? video.options.max_len : null;
  if (rawMin === null && rawMax === null) return [];
  const minLen = rawMin !== null && rawMax !== null ? Math.min(rawMin, rawMax) : rawMin;
  const maxLen = rawMin !== null && rawMax !== null ? Math.max(rawMin, rawMax) : rawMax;

  const warnings: string[] = [];
  clips.forEach((c, idx) => {
    const dur = Math.round((c.end - c.start) * 100) / 100;
    if (minLen !== null && dur < minLen) {
      warnings.push(
        `clip ${idx + 1} ("${c.title}"): duration ${dur}s is below min_len (${minLen}s)`
      );
    }
    if (maxLen !== null && dur > maxLen) {
      warnings.push(
        `clip ${idx + 1} ("${c.title}"): duration ${dur}s exceeds max_len (${maxLen}s)`
      );
    }
  });
  return warnings;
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
  if (!video) throw new Error("video not found");
  if (IN_PROGRESS.includes(video.status)) {
    throw new Error(`video is still being processed (status: ${video.status}); wait for it to finish`);
  }
  if (!Array.isArray(clipsInput) || clipsInput.length === 0) {
    throw new Error("provide at least one valid clip");
  }

  // 1) Validate and build everything before mutating stored clips so invalid input
  //    never wipes out existing clips.
  const durLimit = video.duration && video.duration > 0 ? video.duration : null;
  const prepared: Clip[] = [];
  clipsInput.forEach((item, idx) => {
    const rawStart = Number(item.start);
    const rawEnd = Number(item.end);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd <= rawStart) {
      throw new Error(`clip ${idx + 1}: end must be greater than start`);
    }
    if (rawStart < 0 || (durLimit !== null && rawEnd > durLimit + 0.5)) {
      throw new Error(
        `clip ${idx + 1}: timestamps must stay within video duration (0 to ${durLimit !== null ? Number(durLimit.toFixed(2)) : "?"}s)`
      );
    }
    const start = rawStart;
    const end = durLimit !== null ? Math.min(durLimit, rawEnd) : rawEnd;
    if (end - start < 2) {
      throw new Error(
        `clip ${idx + 1}: each clip must be at least 2 seconds long (got ${(end - start).toFixed(2)}s)`
      );
    }
    const tags = Array.isArray(item.hashtags)
      ? item.hashtags.map((t) => (String(t).startsWith("#") ? String(t) : `#${t}`)).join(" ")
      : String(item.hashtags || "#cutso #shorts");

    prepared.push({
      id: newId(),
      video_id: videoId,
      title: truncateClean(String(item.title || "Selected clip"), 100) || "Selected clip",
      description: truncateClean(String(item.description || ""), 320),
      hashtags: tags,
      start: Math.round(start * 100) / 100,
      end: Math.round(end * 100) / 100,
      score: Math.round(Math.max(1, Math.min(10, Number(item.score ?? 8.5))) * 10) / 10,
      reason: truncateClean(String(item.reason || `generated via ${engine}`), 240),
      created_at: now(),
    });
  });

  // Persist only after validation succeeds. Replaces clips unless append=true.
  transaction(() => {
    if (!opts.append) {
      for (const clip of db.clips.where("video_id", videoId)) {
        db.clips.delete(clip.id);
      }
    }
    for (const clip of prepared) db.clips.set(clip.id, clip);

    video.status = "ready";
    video.analysis_engine = engine;
    video.ai_label = opts.aiLabel ?? null;
    video.error = null;
    video.error_detail = null;
    db.videos.update(video);
  });

  emitStateChange(`video:${videoId}`);
  return listClips(videoId, opts.sort ?? "score");
}

export async function generateClipsForVideo(
  videoId: string,
  overrideOpts?: AnalysisOptions,
  forceEngine?: "gemini" | "heuristic",
  onLog?: (text: string, level?: "info" | "warn") => void
): Promise<{
  clips: Clip[];
  engine: "ai" | "gemini" | "heuristic";
  ai_error: string | null;
  warning: string | null;
}> {
  const video = db.videos.get(videoId);
  if (!video) throw new Error("video not found");
  if (IN_PROGRESS.includes(video.status)) {
    throw new Error(`video is still being processed (status: ${video.status}); wait for it to finish`);
  }

  const opts = validateAndSanitizeAnalysisOptions(
    { ...(overrideOpts || {}), save_as_draft: false } as Record<string, unknown>,
    video.options
  );
  video.options = opts;
  db.videos.update(video);

  const tr: Transcript = db.transcripts.get(videoId) || {
    language: "und",
    duration: video.duration || 120,
    source: "none",
    segments: [],
  };

  const logSelect = (msg: string, level: "info" | "warn" = "info") => {
    if (onLog) onLog(msg, level);
    else appendLog(video, undefined, "select", msg, level);
  };

  logSelect(
    `Selecting clips (transcript=${tr.segments.length} segments, source=${tr.source}, target=${opts.min_len ?? 20}-${opts.max_len ?? 75}s, focus=${opts.focus || "viral"})`
  );

  const prevTrWarning =
    video.warning && /transcri|whisper|youtube|subtitles/i.test(video.warning)
      ? video.warning
          .split(" · ")
          .filter((part) => /transcri|whisper|youtube|subtitles/i.test(part))
          .join(" · ")
      : null;

  let found: SelectedClip[] = [];
  let engine: "ai" | "gemini" | "heuristic" = "heuristic";
  let aiLabel: string | null = null;
  let aiError: string | null = null;
  let aiWarning: string | null = null;

  if (forceEngine !== "heuristic" && isAiConfigured(video.user_id) && tr.segments.length > 0) {
    const cfg = resolveAiConfig(video.user_id);
    try {
      logSelect(`Calling ${cfg?.provider_name || "AI"} (${cfg?.model || ""}) to rank and title best clips...`);
      const res = await selectClipsWithAI(tr, video, opts, video.user_id);
      found = res.clips;
      engine = res.provider === "gemini" ? "gemini" : "ai";
      aiLabel = res.engineLabel;
      if (found.length === 0) {
        aiError = "AI responded but returned no valid clips within the requested criteria";
        aiWarning = `${cfg?.provider_name || "AI"} returned no valid clips; generated clips using automatic mode.`;
        logSelect(`AI returned 0 valid clips; falling back to local heuristic`, "warn");
      } else {
        logSelect(`${res.engineLabel} selected ${found.length} clips`);
      }
    } catch (err) {
      log.warn("ai", "clip selection failed; using local heuristic", err);
      aiError = err instanceof Error ? err.message : String(err);
      aiWarning = `${cfg?.provider_name || "AI"} failed (${aiError}); generated clips using automatic mode.`;
      logSelect(`AI failed (${aiError}); falling back to local heuristic`, "warn");
      found = [];
    }
  } else if (forceEngine !== "heuristic" && isAiConfigured(video.user_id) && tr.segments.length === 0) {
    aiError = "no transcript available to send to AI";
    aiWarning = "No transcript available to send to AI; clips generated automatically.";
    logSelect("No transcript available for AI; using fallback", "warn");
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

  video.warning = [prevTrWarning, aiWarning].filter(Boolean).join(" · ") || null;
  const saved = transaction(() => {
    db.videos.update(video);
    return saveManualClips(videoId, found, engine, { aiLabel });
  });
  if (!onLog) {
    appendLog(video, undefined, "done", `Saved ${saved.length} clips (${aiLabel || engine})`, "info");
  }
  return { clips: saved, engine, ai_error: aiError, warning: video.warning ?? null };
}

export function listClips(
  videoId: string,
  sort: "score" | "chronological" = "score"
): Clip[] {
  const video = db.videos.get(videoId);
  const rows = db.clips.where("video_id", videoId).map((clip) => clipView(clip, video));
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
  sanitizeSmartFraming(raw, out);
  if (raw.mode !== undefined && raw.mode !== null) {
    const mode = String(raw.mode);
    if (!["fill", "blur"].includes(mode)) {
      throw new Error(`invalid mode: "${mode}" (use fill or blur)`);
    }
    out.mode = mode as "fill" | "blur";
  }
  if (raw.caption_style !== undefined && raw.caption_style !== null) {
    const cs = String(raw.caption_style);
    if (!["yellow", "white", "violet"].includes(cs)) {
      throw new Error(`invalid caption_style: "${cs}" (use yellow, white, or violet)`);
    }
    out.caption_style = cs as "yellow" | "white" | "violet";
  }
  if (raw.caption_size !== undefined && raw.caption_size !== null) {
    const csz = String(raw.caption_size);
    if (!["sm", "md", "lg", "xl"].includes(csz)) {
      throw new Error(`invalid caption_size: "${csz}" (use sm, md, lg, or xl)`);
    }
    out.caption_size = csz as "sm" | "md" | "lg" | "xl";
  }
  if (raw.title_position !== undefined && raw.title_position !== null) {
    const tp = String(raw.title_position);
    if (!["top", "center", "bottom"].includes(tp)) {
      throw new Error(`invalid title_position: "${tp}" (use top, center, or bottom)`);
    }
    out.title_position = tp as "top" | "center" | "bottom";
  }
  if (raw.title_duration !== undefined && raw.title_duration !== null) {
    const td = String(raw.title_duration);
    if (!["always", "start"].includes(td)) {
      throw new Error(`invalid title_duration: "${td}" (use always or start)`);
    }
    out.title_duration = td as "always" | "start";
  }
  if (raw.title_background !== undefined && raw.title_background !== null) {
    const tb = String(raw.title_background);
    if (!["none", "dark", "accent"].includes(tb)) {
      throw new Error(`invalid title_background: "${tb}" (use none, dark, or accent)`);
    }
    out.title_background = tb as "none" | "dark" | "accent";
  }
  if (raw.crop_x !== undefined && raw.crop_x !== null) {
    const cx = Number(raw.crop_x);
    if (!Number.isFinite(cx) || cx < 0 || cx > 1) {
      throw new Error("crop_x must be between 0.0 and 1.0");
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
  const generic = ["imported from url", "importado por link", "local file", "arquivo local", "link externo", "external link"];
  if (author && !generic.includes(author.toLowerCase())) {
    return `Credits: ${author}`.slice(0, 80);
  }
  return "";
}

function clipView(clip: Clip, video?: Video): Clip {
  const { layout_key, ...fields } = clip;
  return {
    ...fields,
    smart_framing: clip.options?.smart_framing ?? video?.options.smart_framing ?? "off",
    layout: clip.layout ?? null,
  };
}

export function updateClip(c: Clip, body: Record<string, unknown>): Clip {
  const start = body.start !== undefined ? Number(body.start) : c.start;
  const end = body.end !== undefined ? Number(body.end) : c.end;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error("end must be greater than start");
  }
  const clipVideo = db.videos.get(c.video_id);
  if (start < 0 || (clipVideo?.duration && end > clipVideo.duration + 0.5)) {
    const durStr = clipVideo?.duration ? ` (0 to ${Number(clipVideo.duration.toFixed(2))}s)` : "";
    throw new Error(`timestamps must stay within video duration${durStr}`);
  }
  const rawOptions =
    body.options && typeof body.options === "object" && !Array.isArray(body.options)
      ? { ...(body.options as Record<string, unknown>) }
      : {};
  for (const k of [
    "mode",
    "crop_x",
    "smart_framing",
    "face_min_height",
    "min_segment",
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
  if (rawOptions.smart_framing === null && nextOptions) delete nextOptions.smart_framing;

  if (typeof body.title === "string") c.title = body.title;
  if (typeof body.description === "string") c.description = body.description;
  if (typeof body.hashtags === "string") c.hashtags = body.hashtags;
  if (start !== c.start || end !== c.end ||
      (nextOptions?.face_min_height ?? clipVideo?.options.face_min_height ?? DEFAULT_FACE_MIN_HEIGHT) !==
        (c.options?.face_min_height ?? clipVideo?.options.face_min_height ?? DEFAULT_FACE_MIN_HEIGHT) ||
      (nextOptions?.min_segment ?? clipVideo?.options.min_segment ?? DEFAULT_MIN_SEGMENT) !==
        (c.options?.min_segment ?? clipVideo?.options.min_segment ?? DEFAULT_MIN_SEGMENT)) {
    delete c.layout;
    delete c.layout_key;
  }
  c.start = start;
  c.end = end;
  if (nextOptions) c.options = nextOptions;
  db.clips.update(c);
  return clipView(c, clipVideo);
}

export function startRender(
  clipId: string,
  userId: number,
  options: Record<string, unknown> = {}
): { render_id: string; job_id: string } {
  assertAcceptingNewJobs();
  const clip = db.clips.get(clipId);
  if (!clip) throw new Error("clip not found");

  const source = db.videos.get(clip.video_id);
  if (!source || !source.has_real_media || !source.path || !fs.existsSync(source.path)) {
    throw new Error(
      "original video is not available on the server (download failed or file removed); import the video again before rendering"
    );
  }
  const renderOverrides = sanitizeClipOptions(options);
  // Keep the existing persistence of manual render preferences. Framing overrides
  // apply only to the requested render and clip defaults are edited via updateClip.
  const { smart_framing, face_min_height, min_segment, ...manualOverrides } = renderOverrides;
  const nextClipOptions = { ...clip.options, ...manualOverrides };
  const dur = clip.end - clip.start;
  const maxSeconds =
    typeof options.max_seconds === "number" && options.max_seconds > 0
      ? Number(options.max_seconds)
      : null;
  if (dur <= 0) throw new Error("end must be greater than start");
  if (maxSeconds && dur > maxSeconds) {
    throw new Error(
      `clip is ${dur.toFixed(1)}s long and the configured limit is ${maxSeconds.toFixed(0)}s`
    );
  }


  const rid = newId();
  const jid = newId();
  const ts = now();

  transaction(() => {
    if (Object.keys(nextClipOptions).length) {
      clip.options = nextClipOptions;
      db.clips.update(clip);
    }
    db.renders.set(rid, {
      id: rid,
      clip_id: clipId,
      job_id: jid,
      path: null,
      options: JSON.stringify({ ...options, ...renderOverrides }),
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
      message: "rendering",
      error: null,
      created_at: ts,
      updated_at: ts,
    });
  });

  enqueueRenderTask(rid, jid);
  return { render_id: rid, job_id: jid };
}

export function deleteRender(renderId: string): boolean {
  const r = db.renders.get(renderId);
  if (!r) return false;
  db.renders.delete(r.id);
  onCommit(() => {
    cancelQueuedOrActiveEntity("render", r.id);
    if (r.path) fs.rmSync(r.path, { force: true });
    cleanupPartialRenderFiles(r.id);
  });
  return true;
}

export function deleteClip(clipId: string): boolean {
  return transaction(() => {
    for (const render of db.renders.where("clip_id", clipId)) deleteRender(render.id);
    return db.clips.delete(clipId);
  });
}

export function deleteVideoProject(videoId: string): boolean {
  if (!db.videos.has(videoId)) return false;
  return transaction(() => {
    for (const clip of listClips(videoId)) deleteClip(clip.id);
    db.transcripts.delete(videoId);
    db.videos.delete(videoId);
    onCommit(() => {
      cancelQueuedOrActiveEntity("video", videoId);
      const active = activeTranscriptions.get(videoId);
      if (active) {
        active.skipped = true;
        active.controller.abort();
        activeTranscriptions.delete(videoId);
      }
      const root = path.resolve(VIDEOS_DIR);
      const directory = path.resolve(root, videoId);
      if (directory.startsWith(root + path.sep)) fs.rmSync(directory, { recursive: true, force: true });
    });
    return true;
  });
}

const activeFraming = new Map<string, Promise<LayoutSegment[]>>();

async function getOrAnalyzeLayout(
  clip: Clip, videoPath: string, faceMinHeight: number, minSegment: number, job: Job, signal?: AbortSignal
): Promise<LayoutSegment[]> {
  signal?.throwIfAborted();
  // Refresh cached layouts when the detector logic changes.
  const key = JSON.stringify([
    SMART_FRAMING_REVISION, clip.start, clip.end, faceMinHeight, minSegment, process.env.CUTSO_YUNET_MODEL ?? "",
  ]);
  const current = db.clips.get(clip.id);
  if (current?.layout_key === key && current.layout?.length) return current.layout;

  setJob(job, 15, "analisando enquadramento");
  const analysisId = `${clip.id}:${key}`;
  const pending = activeFraming.get(analysisId);
  if (pending) {
    try {
      return await pending;
    } catch (error) {
      // The initiating render can be cancelled while another still needs this layout.
      if (!(error instanceof Error) || error.name !== "AbortError") throw error;
      return getOrAnalyzeLayout(clip, videoPath, faceMinHeight, minSegment, job, signal);
    }
  }

  const analysis = analyzeFraming(videoPath, clip.start, clip.end, faceMinHeight, minSegment, signal);
  activeFraming.set(analysisId, analysis);
  try {
    const layout = await analysis;
    const updated = db.clips.get(clip.id);
    if (updated && updated.start === clip.start && updated.end === clip.end &&
        updated.options?.face_min_height === clip.options?.face_min_height &&
        updated.options?.min_segment === clip.options?.min_segment) {
      updated.layout = layout;
      updated.layout_key = key;
      db.clips.update(updated);
    }
    return layout;
  } finally {
    activeFraming.delete(analysisId);
  }
}

async function processRenderJob(renderId: string, jobId: string, workerSignal?: AbortSignal): Promise<void> {
  const r = db.renders.get(renderId);
  const job = db.jobs.get(jobId);
  const clip = r ? db.clips.get(r.clip_id) : undefined;
  const video = clip ? db.videos.get(clip.video_id) : undefined;
  if (!r || !job || !clip || !video) return;

  if (workerSignal?.aborted || shuttingDown) {
    cleanupPartialRenderFiles(renderId);
    r.status = "queued";
    r.path = null;
    r.error = null;
    job.status = "queued";
    job.progress = 10;
    job.message = "paused for server update; will resume on startup";
    job.updated_at = now();
    transaction(() => {
      db.renders.update(r);
      db.jobs.update(job);
    });
    emitStateChange(`render:${renderId}`, `job:${jobId}`);
    return;
  }

  cleanupPartialRenderFiles(renderId);
  r.status = "processing";
  r.job_id = jobId;
  job.status = "running";
  transaction(() => {
    setJob(job, 15, "rendering");
    db.renders.update(r);
    db.jobs.update(job);
  });

  const out = path.join(RENDERS_DIR, `${renderId}.mp4`);
  ensureDirs();

  try {
    const opts = JSON.parse(r.options || "{}") as ClipRenderOptions & { max_seconds?: number | null };
    const transcript = db.transcripts.get(clip.video_id) || {
      language: "und",
      duration: video.duration || 60,
      source: "none",
      segments: [],
    };

    if (!video.path) throw new Error("original video unavailable");
    const showCredits = opts.show_credits ?? clip.options?.show_credits ?? video.options.show_credits ?? false;
    const creditsText = showCredits
      ? resolveClipCreditsText(video, opts.credits_text ?? clip.options?.credits_text ?? video.options.credits_text)
      : "";
    const warnings: string[] = [];
    let layout: LayoutSegment[] | undefined;
    const smartFraming = opts.smart_framing ?? clip.options?.smart_framing ?? video.options.smart_framing ?? "off";
    const maxSeconds = typeof opts.max_seconds === "number" && opts.max_seconds > 0 ? opts.max_seconds : null;
    if (smartFraming === "auto" && opts.mode == null && opts.crop_x == null &&
        (!maxSeconds || clip.end - clip.start <= maxSeconds)) {
      const faceMinHeight = opts.face_min_height ?? clip.options?.face_min_height ?? video.options.face_min_height ?? DEFAULT_FACE_MIN_HEIGHT;
      const minSegment = opts.min_segment ?? clip.options?.min_segment ?? video.options.min_segment ?? DEFAULT_MIN_SEGMENT;
      try {
        layout = await getOrAnalyzeLayout(clip, video.path, faceMinHeight, minSegment, job, workerSignal);
      } catch (error) {
        if (workerSignal?.aborted) throw error;
        const detail = error as Error & { stderr?: string; code?: string };
        const reason = detail.code === "ENOENT" ? "Python indisponível" : lastLine(detail.stderr || "") || detail.message.split("\n")[0];
        warnings.push(`smart_framing indisponível: ${reason}`);
      }
      if (job.message !== "rendering") setJob(job, 15, "rendering");
    }
    r.warnings = warnings;
    const info = await renderClip({
      videoPath: video.path,
      transcript,
      start: clip.start,
      end: clip.end,
      outPath: out,
      layout,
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
      maxSeconds,
      signal: workerSignal,
      onProgress: (pct) => {
        const mapped = 15 + Math.round(pct * 0.8);
        if (mapped > job.progress) {
          setJob(job, mapped, "rendering");
        }
      },
    });

    r.status = "completed";
    r.path = out;
    r.size = info.size;
    r.duration = info.duration;
    r.error = null;
    job.status = "done";
    job.progress = 100;
    job.message = "ready";
    job.updated_at = now();
    transaction(() => {
      db.renders.update(r);
      db.jobs.update(job);
    });
    emitStateChange(`render:${renderId}`, `job:${jobId}`);
  } catch (err) {
    cleanupPartialRenderFiles(renderId);
    if (
      isShutdownError(err) ||
      workerSignal?.aborted ||
      shuttingDown ||
      (err instanceof Error && err.name === "AbortError")
    ) {
      r.status = "queued";
      r.path = null;
      r.error = null;
      job.status = "queued";
      job.progress = 10;
      job.message = "paused for server update; will resume on startup";
      job.updated_at = now();
      transaction(() => {
        db.renders.update(r);
        db.jobs.update(job);
      });
      emitStateChange(`render:${renderId}`, `job:${jobId}`);
      return;
    }
    log.error("render", `render ${renderId} failed`, err);
    r.status = "failed";
    r.error = err instanceof Error ? err.message.slice(0, 500) : "render failed";
    job.status = "failed";
    job.error = r.error;
    job.updated_at = now();
    transaction(() => {
      db.renders.update(r);
      db.jobs.update(job);
    });
    emitStateChange(`render:${renderId}`, `job:${jobId}`);
  }
}

export function startScheduler(): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    void publishScheduledPosts().catch((error) => log.error("scheduler", "Could not process scheduled posts", error));
  }, 5000);
}

async function publishScheduledPosts(): Promise<void> {
  if (shuttingDown) return;
  const current = now();
  for (const post of db.posts.where("status", "scheduled")) {
    if (shuttingDown) break;
    if (post.status === "scheduled" && post.scheduled_at <= current) {
      if (!claimScheduledPost(post.id)) continue;
      try {
        const acc = db.accounts.get(post.account_id);
        const render = db.renders.get(post.render_id);
        const prov = getProvider(post.provider);
        if (!acc || !prov) throw new Error("account or provider was removed");
        if (!render?.path || !fs.existsSync(render.path)) {
          throw new Error("rendered file no longer exists");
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
        log.error("scheduler", `post ${post.id} failed`, err);
        post.status = "failed";
        post.error = err instanceof Error ? err.message.slice(0, 500) : "publish failed";
      }
      db.posts.update(post);
    }
  }
}

export function stopScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

function ensureAnalyzeJob(video: Video, message: string): Job {
  const existing =
    (video.active_job_id && db.jobs.get(video.active_job_id)) || findLatestVideoJob(video.id);
  if (existing) {
    existing.status = "queued";
    existing.message = message;
    existing.error = null;
    existing.error_detail = null;
    existing.updated_at = now();
    video.active_job_id = existing.id;
    return existing;
  }
  const jid = video.active_job_id || newId();
  const ts = now();
  const created: Job = {
    id: jid,
    kind: "analyze",
    payload: JSON.stringify({ video_id: video.id }),
    user_id: video.user_id,
    status: "queued",
    progress: 15,
    message,
    error: null,
    error_detail: null,
    logs: video.logs ? [...video.logs] : [],
    created_at: ts,
    updated_at: ts,
  };
  db.jobs.set(jid, created);
  video.active_job_id = jid;
  return created;
}

function ensureRenderJobRecord(r: Render, userId: number): Job {
  const existing = (r.job_id && db.jobs.get(r.job_id)) || findRenderJob(r.id);
  if (existing) {
    existing.status = "queued";
    existing.progress = 10;
    existing.message = "queued for automatic resume";
    existing.error = null;
    existing.updated_at = now();
    r.job_id = existing.id;
    return existing;
  }
  const jid = r.job_id || newId();
  const ts = now();
  const created: Job = {
    id: jid,
    kind: "render",
    payload: JSON.stringify({ render_id: r.id }),
    user_id: userId,
    status: "queued",
    progress: 10,
    message: "queued for automatic resume",
    error: null,
    created_at: ts,
    updated_at: ts,
  };
  db.jobs.set(jid, created);
  r.job_id = jid;
  return created;
}

export async function resumeInterruptedJobsOnBoot(): Promise<{
  resumed_videos: number;
  resumed_renders: number;
}> {
  if (shuttingDown) return { resumed_videos: 0, resumed_renders: 0 };
  ensureDirs();

  let resumedVideos = 0;
  let resumedRenders = 0;

  const videosSorted = [...db.videos.values()].sort((a, b) => a.created_at - b.created_at);
  for (const v of videosSorted) {
    const isResumable =
      ["queued", "downloading", "transcribing", "selecting"].includes(v.status) ||
      Boolean(v.pending_action);
    if (!isResumable) continue;

    if (v.pending_action === "transcribe") {
      if (!v.path || !fs.existsSync(v.path) || !(await isValidLocalMedia(v.path))) {
        const job = ensureAnalyzeJob(v, "video file missing");
        const fallbackStatus =
          v.previous_status && v.previous_status !== "transcribing"
            ? v.previous_status
            : listClips(v.id).length > 0
              ? "ready"
              : "failed";
        v.status = fallbackStatus;
        v.warning = "video file missing on disk after server restart";
        clearVideoCheckpoint(v);
        job.status = "failed";
        job.error = v.warning;
        job.updated_at = now();
        appendLog(v, job, "error", "Could not resume re-transcription: source video file missing", "error");
        continue;
      }
      const job = ensureAnalyzeJob(v, "resuming transcription after server restart");
      v.status = "transcribing";
      v.resume_stage = "transcribing";
      appendLog(v, job, "transcribe", "Server restarted — resuming re-transcription from checkpoint", "info");
      const lang = v.transcribe_language || undefined;
      enqueueVideoTask(v.id, job.id, (sig) => processTranscribeJob(v.id, job.id, lang, sig));
      resumedVideos++;
      continue;
    }

    const vDir = path.join(VIDEOS_DIR, v.id);
    cleanupPartialVideoFiles(vDir);
    const hasValidMedia = Boolean(v.path && (await isValidLocalMedia(v.path)));

    if (hasValidMedia) {
      v.has_real_media = true;
      const hasTranscript = db.transcripts.has(v.id);
      if ((v.resume_stage === "selecting" || v.status === "selecting") && hasTranscript) {
        const job = ensureAnalyzeJob(v, "resuming clip selection after server restart");
        v.resume_stage = "selecting";
        v.status = "selecting";
        appendLog(
          v,
          job,
          "select",
          "Server restarted — resuming from clip selection stage (media & transcript preserved)",
          "info"
        );
        enqueueVideoTask(v.id, job.id, (sig) =>
          v.source_url
            ? processAnalyzeUrlJob(v.id, job.id, sig)
            : processAnalyzeFileJob(v.id, job.id, sig)
        );
        resumedVideos++;
      } else {
        const job = ensureAnalyzeJob(v, "resuming transcription after server restart");
        v.resume_stage = "transcribing";
        v.status = "transcribing";
        appendLog(
          v,
          job,
          "transcribe",
          "Server restarted — resuming from transcription stage (media already on disk)",
          "info"
        );
        enqueueVideoTask(v.id, job.id, (sig) =>
          v.source_url
            ? processAnalyzeUrlJob(v.id, job.id, sig)
            : processAnalyzeFileJob(v.id, job.id, sig)
        );
        resumedVideos++;
      }
    } else if (v.source_url) {
      if (v.path) {
        fs.rmSync(v.path, { force: true });
        v.path = null;
      }
      v.has_real_media = false;
      v.resume_stage = "downloading";
      v.status = "downloading";
      v.pending_action = "analyze_url";
      const job = ensureAnalyzeJob(v, "resuming download after server restart");
      appendLog(
        v,
        job,
        "download",
        "Server restarted — resuming from download stage",
        "info"
      );
      enqueueVideoTask(v.id, job.id, (sig) => processAnalyzeUrlJob(v.id, job.id, sig));
      resumedVideos++;
    } else {
      const job = ensureAnalyzeJob(v, "uploaded file missing");
      failAnalysis(v, job, new Error("uploaded video file is no longer on disk after server restart"));
    }
  }

  const rendersSorted = [...db.renders.values()].sort((a, b) => a.created_at - b.created_at);
  for (const r of rendersSorted) {
    if (!["queued", "processing"].includes(r.status)) continue;
    const clip = db.clips.get(r.clip_id);
    const video = clip ? db.videos.get(clip.video_id) : undefined;
    cleanupPartialRenderFiles(r.id);

    if (!clip || !video || !video.has_real_media || !video.path || !fs.existsSync(video.path)) {
      r.status = "failed";
      r.path = null;
      r.error = "source video missing after server restart";
      const oldJob = (r.job_id && db.jobs.get(r.job_id)) || findRenderJob(r.id);
      if (oldJob) {
        oldJob.status = "failed";
        oldJob.error = r.error;
        oldJob.updated_at = now();
      }
      transaction(() => {
        db.renders.update(r);
        if (oldJob) db.jobs.update(oldJob);
      });
      continue;
    }

    const job = ensureRenderJobRecord(r, video.user_id);
    r.status = "queued";
    r.path = null;
    r.error = null;
    transaction(() => {
      db.renders.update(r);
      db.jobs.update(job);
    });
    enqueueRenderTask(r.id, job.id);
    resumedRenders++;
  }

  if (resumedVideos > 0 || resumedRenders > 0) {
    log.info("recovery", `boot auto-resume queued ${resumedVideos} video(s) and ${resumedRenders} render(s)`);
  }
  return { resumed_videos: resumedVideos, resumed_renders: resumedRenders };
}

export async function shutdownGracefully(
  signalName: string,
  closeServer?: () => Promise<void>,
  waitMs = Number(process.env.CUTSO_SHUTDOWN_WAIT_MS || 25000)
): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    shuttingDown = true;
    stopScheduler();
    emitStateChange("system:maintenance");
    log.info("shutdown", `received ${signalName}; draining active tasks (waitMs=${waitMs})`);

    if (closeServer) {
      await closeServer().catch(() => undefined);
    }

    const deadline = Date.now() + Math.max(0, Number.isFinite(waitMs) ? waitMs : 25000);
    while (activeWorkers.size > 0 && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      const promises = [...activeWorkers.values()].map((w) => w.promise);
      await Promise.race([
        Promise.allSettled(promises),
        new Promise<void>((resolve) => setTimeout(resolve, Math.min(500, Math.max(25, remaining)))),
      ]);
    }

    if (activeWorkers.size > 0) {
      log.warn("shutdown", `${activeWorkers.size} worker(s) still running after grace window; saving checkpoints`);
      const running = [...activeWorkers.values()];
      for (const w of running) {
        w.controller.abort();
      }
      await Promise.race([
        Promise.allSettled(running.map((w) => w.promise)),
        new Promise<void>((resolve) => setTimeout(resolve, 3000)),
      ]);
    }

    log.info("shutdown", "worker shutdown complete");
  })();
  return shutdownPromise;
}
