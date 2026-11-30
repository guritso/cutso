import { mediaFormatSelector, youtubeCaptionTracks, matchesCaptionLanguage, pendingCaptionWarning, translatedTranscript } from "./captionLanguage.js";
import { translateCaptionBatch } from "./ai.js";
import { onCommit, sql } from "./database.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { isAiConfigured, resolveAiConfig, selectClipsWithAI, truncateClean } from "./ai.js";
import { getSecret, isAdmin, publicRenderUrl } from "./auth.js";
import { RENDERS_DIR, VIDEOS_DIR, ensureDirs } from "./config.js";
import { checkPotProvider, getMediaCookies, getYouTubeCookieHeader, withMediaCookieFile, youtubeConsentCookies } from "./cookies.js";
import { lastLine, log } from "./log.js";
import { LOCAL_MEDIA_INPUT } from "./mediaInput.js";
import { assertVideoSourceUrl, fetchMediaUrl, getMediaProxyUrl, isPlatformVideoUrl, ytDlpEnv } from "./mediaNetwork.js";
import { assertSafeExternalUrl, extractYouTubeId } from "./net.js";
import { getProvider, type PublishResult } from "./providers.js";
import { renderClip } from "./render.js";
import { analyzeFraming, DEFAULT_FACE_MIN_HEIGHT, DEFAULT_MIN_SEGMENT, reframeExternally, sanitizeSmartFraming, SMART_FRAMING_REVISION } from "./smartFraming.js";
import { selectClips, type SelectedClip } from "./select.js";
import {
  getDefaultTranscribeConcurrency,
  getTranscribeConcurrency as getTranscribePoolConcurrency,
  getTranscribeQueuePosition,
  getTranscribeQueueStats,
  hasWhisper,
  hasWhisperCached,
  isTranscriptionSkippedError,
  setTranscribeConcurrency as setTranscribePoolConcurrency,
  transcribeWithWhisper,
} from "./transcribe.js";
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
  type Post,
  type Render,
  type LayoutSegment,
  type Transcript,
  type TranscriptSegment,
  type TranscriptWord,
  type Video,
} from "./store.js";
import { parseYouTubeJson3 } from "./youtubeCaptions.js";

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
let publishStatusTimer: ReturnType<typeof setInterval> | null = null;
let checkingPublishStatus = false;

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
  queued_videos: number;
  queued_renders: number;
  active_workers: number;
  active_total: number;
  safe_to_restart: boolean;
  queues: ReturnType<typeof getConcurrencySettings>["queues"];
} {
  const activeVideos = [...db.videos.values()].filter((v) =>
    ["queued", "downloading", "transcribing", "selecting"].includes(v.status)
  ).length;
  const queuedVideos = [...db.videos.values()].filter((v) => v.status === "queued").length;
  const activeRenders = [...db.renders.values()].filter((r) =>
    ["queued", "processing"].includes(r.status)
  ).length;
  const queuedRenders = [...db.renders.values()].filter((r) => r.status === "queued").length;
  const activeTotal = activeVideos + activeRenders;
  return {
    maintenance_mode: isMaintenanceMode(),
    manual_maintenance: manualMaintenanceMode,
    env_locked: envMaintenanceLocked(),
    shutting_down: shuttingDown,
    active_videos: activeVideos,
    active_renders: activeRenders,
    queued_videos: queuedVideos,
    queued_renders: queuedRenders,
    active_workers: activeWorkers.size,
    active_total: activeTotal,
    safe_to_restart: !shuttingDown && activeTotal === 0,
    queues: getConcurrencySettings().queues,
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

const ENV_DOWNLOAD_CONCURRENCY = clampConcurrency(
  process.env.CUTSO_DOWNLOAD_CONCURRENCY || process.env.CUTSO_VIDEO_CONCURRENCY,
  1
);
const ENV_RENDER_CONCURRENCY = clampConcurrency(process.env.CUTSO_RENDER_CONCURRENCY, 1);

function clampConcurrency(raw: unknown, fallback = 1): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.max(1, Math.min(16, Math.round(n)));
}

export function getDownloadConcurrency(): number {
  return clampConcurrency(db.siteSettings?.concurrency?.download_concurrency, ENV_DOWNLOAD_CONCURRENCY);
}

export function getTranscribeConcurrency(): number {
  return clampConcurrency(
    db.siteSettings?.concurrency?.transcribe_concurrency,
    getDefaultTranscribeConcurrency()
  );
}

export function getRenderConcurrency(): number {
  return clampConcurrency(db.siteSettings?.concurrency?.render_concurrency, ENV_RENDER_CONCURRENCY);
}

export function syncConcurrencyFromSettings(): void {
  const target = getTranscribeConcurrency();
  if (getTranscribePoolConcurrency() !== target) {
    setTranscribePoolConcurrency(target);
  }
}

interface DownloadWaiter {
  videoId: string;
  signal?: AbortSignal;
  resolve: () => void;
  reject: (err: unknown) => void;
  onQueueChange?: (position: number, totalWaiting: number) => void;
  cleanupAbort?: () => void;
}
let activeDownloadCount = 0;
const downloadWaiters: DownloadWaiter[] = [];

function notifyDownloadWaiters(): void {
  const total = downloadWaiters.length;
  for (let i = 0; i < total; i++) {
    try {
      downloadWaiters[i].onQueueChange?.(i + 1, total);
    } catch {
      // ignore listener errors
    }
  }
}

function pumpDownloadQueue(): void {
  if (shuttingDown) return;
  const limit = getDownloadConcurrency();
  while (activeDownloadCount < limit && downloadWaiters.length > 0) {
    const waiter = downloadWaiters.shift()!;
    waiter.cleanupAbort?.();
    if (waiter.signal?.aborted) {
      waiter.reject(new ShutdownInterruptedError());
      continue;
    }
    activeDownloadCount++;
    waiter.resolve();
  }
  notifyDownloadWaiters();
}

function acquireDownloadSlot(
  videoId: string,
  signal?: AbortSignal,
  onQueueChange?: (position: number, totalWaiting: number) => void
): Promise<() => void> {
  if (signal?.aborted || shuttingDown) {
    return Promise.reject(new ShutdownInterruptedError());
  }

  const makeReleaser = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeDownloadCount = Math.max(0, activeDownloadCount - 1);
      pumpDownloadQueue();
    };
  };

  if (activeDownloadCount < getDownloadConcurrency() && downloadWaiters.length === 0) {
    activeDownloadCount++;
    return Promise.resolve(makeReleaser());
  }

  return new Promise<() => void>((resolve, reject) => {
    const waiter: DownloadWaiter = {
      videoId,
      signal,
      resolve: () => resolve(makeReleaser()),
      reject,
      onQueueChange,
    };

    const onAbort = () => {
      const idx = downloadWaiters.indexOf(waiter);
      if (idx >= 0) {
        downloadWaiters.splice(idx, 1);
        notifyDownloadWaiters();
      }
      reject(new ShutdownInterruptedError());
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
    }

    downloadWaiters.push(waiter);
    notifyDownloadWaiters();
    pumpDownloadQueue();
  });
}

export function getConcurrencySettings() {
  syncConcurrencyFromSettings();
  return {
    download_concurrency: getDownloadConcurrency(),
    transcribe_concurrency: getTranscribeConcurrency(),
    render_concurrency: getRenderConcurrency(),
    queues: {
      download: {
        active: activeDownloadCount,
        waiting: downloadWaiters.length,
        limit: getDownloadConcurrency(),
      },
      transcribe: getTranscribeQueueStats(),
      render: {
        active: runningCount("render"),
        waiting: queuedRenderTasks.length,
        limit: getRenderConcurrency(),
      },
    },
  };
}

export function updateConcurrencySettings(input: {
  download_concurrency?: unknown;
  transcribe_concurrency?: unknown;
  render_concurrency?: unknown;
}) {
  const parseField = (val: unknown, fallback: number, name: string): number => {
    if (val === undefined || val === null || val === "") return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 16) {
      throw new Error(`${name} must be an integer between 1 and 16`);
    }
    return n;
  };

  const current = db.siteSettings;
  const next = {
    download_concurrency: parseField(
      input.download_concurrency,
      getDownloadConcurrency(),
      "download_concurrency"
    ),
    transcribe_concurrency: parseField(
      input.transcribe_concurrency,
      getTranscribeConcurrency(),
      "transcribe_concurrency"
    ),
    render_concurrency: parseField(
      input.render_concurrency,
      getRenderConcurrency(),
      "render_concurrency"
    ),
  };
  db.settings.set(1, { ...current, concurrency: next });
  setTranscribePoolConcurrency(next.transcribe_concurrency);
  pumpDownloadQueue();
  pumpQueues();
  emitStateChange("system:concurrency");
  return getConcurrencySettings();
}

export function getVideoQueueInfo(v: {
  id: string;
  status: string;
  resume_stage?: string | null;
}): {
  queue_position: number | null;
  queue_total: number;
  queue_stage: "download" | "transcribe" | null;
} {
  const dlIdx = downloadWaiters.findIndex((w) => w.videoId === v.id);
  if (dlIdx >= 0) {
    return {
      queue_position: dlIdx + 1,
      queue_total: downloadWaiters.length,
      queue_stage: "download",
    };
  }
  const trPos = getTranscribeQueuePosition(v.id);
  if (trPos) {
    return {
      queue_position: trPos.position,
      queue_total: trPos.waiting,
      queue_stage: "transcribe",
    };
  }
  if (v.status === "queued") {
    const qIdx = queuedVideoTasks.findIndex((t) => t.entityId === v.id);
    if (qIdx >= 0) {
      return {
        queue_position: qIdx + 1,
        queue_total: queuedVideoTasks.length,
        queue_stage: v.resume_stage === "transcribing" ? "transcribe" : "download",
      };
    }
  }
  return { queue_position: null, queue_total: 0, queue_stage: null };
}

export function getRenderQueueInfo(r: { id: string; status: string }): {
  queue_position: number | null;
  queue_total: number;
  queue_stage: "render" | null;
} {
  if (r.status !== "queued") {
    return { queue_position: null, queue_total: 0, queue_stage: null };
  }
  const idx = queuedRenderTasks.findIndex((t) => t.entityId === r.id);
  if (idx >= 0) {
    return {
      queue_position: idx + 1,
      queue_total: queuedRenderTasks.length,
      queue_stage: "render",
    };
  }
  return {
    queue_position: null,
    queue_total: queuedRenderTasks.length,
    queue_stage: "render",
  };
}

function runningCount(kind: "video" | "render"): number {
  let n = 0;
  for (const w of activeWorkers.values()) {
    if (w.kind === kind) n++;
  }
  return n;
}

function pumpQueues(): void {
  if (shuttingDown) return;
  syncConcurrencyFromSettings();

  const videoPipelineCap = Math.max(32, getDownloadConcurrency() + getTranscribeConcurrency());
  while (runningCount("video") < videoPipelineCap && queuedVideoTasks.length > 0) {
    const task = queuedVideoTasks.shift()!;
    if (activeWorkers.has(task.key)) continue;
    startWorker(task);
  }

  const renderCap = getRenderConcurrency();
  while (runningCount("render") < renderCap && queuedRenderTasks.length > 0) {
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

function cancelQueuedOrActiveEntity(kind: "video" | "render", entityId: string, reason?: string): void {
  const key = `${kind}:${entityId}`;
  const list = kind === "video" ? queuedVideoTasks : queuedRenderTasks;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].key === key) list.splice(i, 1);
  }
  if (kind === "video") {
    for (let i = downloadWaiters.length - 1; i >= 0; i--) {
      if (downloadWaiters[i].videoId === entityId) {
        const w = downloadWaiters.splice(i, 1)[0];
        w.cleanupAbort?.();
        w.reject(new ShutdownInterruptedError());
      }
    }
    notifyDownloadWaiters();
  }
  const active = activeWorkers.get(key);
  if (active) active.controller.abort(reason);
}

export function resetQueuesForTest(): void {
  queuedVideoTasks.length = 0;
  queuedRenderTasks.length = 0;
  for (const w of downloadWaiters.splice(0)) {
    w.cleanupAbort?.();
  }
  activeDownloadCount = 0;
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

export interface MediaProbe {
  title: string;
  author: string;
  duration: number;
  duration_detected: boolean;
  resolution: string | null;
  thumbnail_url: string | null;
  thumbnail_proxy_url?: string | null;
  is_live?: boolean;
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
  workerSignal?: AbortSignal,
  cookieHeader = getYouTubeCookieHeader(userId)
): Promise<string | null> {
  if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
  const combo = combineAbortSignals(AbortSignal.timeout(9000), workerSignal);
  try {
    const pageRes = await fetchMediaUrl(`https://www.youtube.com/watch?v=${ytId}`, {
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
  workerSignal?: AbortSignal,
  cookieHeader = getYouTubeCookieHeader(userId)
): Promise<{
  duration: number;
  title?: string;
  author?: string;
  captionTracks?: Array<{ baseUrl?: string; languageCode?: string; kind?: string }>;
} | null> {
  if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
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

      const res = await fetchMediaUrl("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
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

function isYouTubeHost(hostname: string): boolean {
  return /(?:^|\.)(?:youtube\.com|youtu\.be)\.?$/i.test(hostname);
}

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

function ytDlpVideoUrl(url: string): string {
  const parsed = new URL(url);
  if (/(?:^|\.)ixigua\.com\.?$/i.test(parsed.hostname) && /^\/(?:video\/)?\d+$/.test(parsed.pathname)) {
    // The Xigua extractor expects a separator after the video ID.
    parsed.pathname += "/";
    return parsed.href;
  }
  return url;
}

async function withYtDlpArgs<T>(
  cookies: string | undefined,
  opts: {
    quiet?: boolean;
    extractorArgs?: string;
    potUrl?: string;
    ipv4?: boolean;
    verbose?: boolean;
    impersonate?: string;
  },
  run: (args: string[]) => Promise<T>
): Promise<T> {
  const args = [
    "--ignore-config",
    "--proxy", await getMediaProxyUrl(),
    "--downloader", "native",
    "--downloader-args", "ffmpeg_i:-protocol_whitelist pipe",
    "--postprocessor-args", "ffmpeg_i:-protocol_whitelist file,pipe",
    "--no-playlist",
    "--js-runtimes",
    "node",
    "--remote-components",
    "ejs:github",
  ];
  if (opts.quiet) args.push("--no-warnings");
  if (opts.verbose && !opts.quiet) args.push("-v");
  if (opts.ipv4) args.push("-4");
  if (opts.impersonate) {
    args.push("--impersonate", opts.impersonate);
  }
  if (opts.potUrl) {
    args.push("--extractor-args", `youtubepot-bgutilhttp:base_url=${opts.potUrl}`);
  }
  if (opts.extractorArgs) args.push("--extractor-args", opts.extractorArgs);
  return withMediaCookieFile(cookies, (file) => {
    if (file) args.push("--cookies", file);
    return run(args);
  });
}

export class UnsupportedVideoUrlError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedVideoUrlError";
  }
}

const DIRECT_VIDEO_FILE_RE = /\.(mp4|mov|webm|mkv|m4v)$/i;

const NON_VIDEO_EXT_RE =
  /\.(?:jpe?g|png|gif|webp|svg|ico|bmp|pdf|zip|rar|7z|tar|gz|txt|csv|json|xml|css|js|mjs|woff2?|ttf|eot|exe|dmg|apk|ipa)$/i;

const NON_MEDIA_PORTAL_ROOTS_RE = /^(?:www\.|m\.)?(?:github\.com|google\.[a-z.]+|bing\.com|duckduckgo\.com|yahoo\.com)$/i;

const SEARCH_ENGINE_HOSTS_RE = /^(?:www\.)?(?:google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.com)$/i;

export function assertValidVideoCandidateUrl(rawUrl: string): URL {
  const parsed = assertVideoSourceUrl(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (NON_VIDEO_EXT_RE.test(parsed.pathname)) {
    throw new UnsupportedVideoUrlError("Unsupported URL or no video found at this link.");
  }
  if (SEARCH_ENGINE_HOSTS_RE.test(host)) {
    throw new UnsupportedVideoUrlError("Unsupported URL or no video found at this link.");
  }
  if (
    parsed.pathname === "/" &&
    !parsed.search &&
    !parsed.hash &&
    (isPlatformVideoUrl(parsed) || NON_MEDIA_PORTAL_ROOTS_RE.test(host))
  ) {
    throw new UnsupportedVideoUrlError("Paste the direct link to a video, livestream, or media file.");
  }
  return parsed;
}

function pickBestThumbnail(
  thumbs?: Array<{ url?: string; width?: number; height?: number; preference?: number }>
): string | null {
  if (!Array.isArray(thumbs) || thumbs.length === 0) return null;
  const valid = thumbs.filter((t) => typeof t?.url === "string" && /^https?:\/\//i.test(t.url));
  if (!valid.length) return null;
  valid.sort((a, b) => {
    const scoreA = (a.preference ?? 0) * 10000 + (a.width ?? 0) * (a.height ?? 0);
    const scoreB = (b.preference ?? 0) * 10000 + (b.width ?? 0) * (b.height ?? 0);
    return scoreB - scoreA;
  });
  return valid[0].url || null;
}

function signThumbnailProxyToken(imageUrl: string, refererUrl?: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      u: imageUrl,
      r: refererUrl || "",
      exp: Date.now() + 3600_000,
    })
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", getSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyThumbnailProxyToken(token: string): { url: string; referer: string } | null {
  try {
    const [payloadB64, sigB64] = String(token || "").split(".");
    if (!payloadB64 || !sigB64) return null;
    const expected = crypto.createHmac("sha256", getSecret()).update(payloadB64).digest();
    const actual = Buffer.from(sigB64, "base64url");
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      return null;
    }
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      u?: string;
      r?: string;
      exp?: number;
    };
    if (!parsed.u || typeof parsed.exp !== "number" || parsed.exp < Date.now()) {
      return null;
    }
    assertSafeExternalUrl(parsed.u);
    let referer = "";
    if (parsed.r) {
      try {
        referer = assertSafeExternalUrl(parsed.r).origin + "/";
      } catch {
        referer = "";
      }
    }
    return { url: parsed.u, referer };
  } catch {
    return null;
  }
}

export function getThumbnailProxyUrl(imageUrl: string | null | undefined, sourceUrl?: string | null): string | null {
  if (!imageUrl) return null;
  try {
    assertSafeExternalUrl(imageUrl);
    return `/api/videos/thumb-proxy?t=${encodeURIComponent(signThumbnailProxyToken(imageUrl, sourceUrl || undefined))}`;
  } catch {
    return null;
  }
}

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

async function fetchKickThumbnail(rawUrl: string): Promise<{ thumbnail_url: string | null; title?: string; author?: string; is_live?: boolean }> {
  try {
    const parsed = new URL(rawUrl);
    if (!/(?:^|\.)kick\.com$/i.test(parsed.hostname)) return { thumbnail_url: null };
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_UA,
      Accept: "application/json, text/html;q=0.9, */*;q=0.8",
      Referer: "https://kick.com/",
      Origin: "https://kick.com",
    };

    const vodMatch = parsed.pathname.match(/\/videos\/([0-9a-f-]{8,})/i) || parsed.pathname.match(/^\/video\/([0-9a-f-]{8,})/i);
    if (vodMatch) {
      const r = await fetchMediaUrl(`https://kick.com/api/v1/video/${encodeURIComponent(vodMatch[1])}`, {
        headers,
        signal: AbortSignal.timeout(6000),
      }).catch(() => null);
      if (r?.ok) {
        const data = (await r.json()) as {
          thumbnail?: string | { src?: string; url?: string };
          livestream?: { session_title?: string; thumbnail?: { src?: string; url?: string }; channel?: { slug?: string; user?: { username?: string } } };
        };
        const thumb =
          (typeof data.thumbnail === "string" ? data.thumbnail : data.thumbnail?.src || data.thumbnail?.url) ||
          data.livestream?.thumbnail?.src ||
          data.livestream?.thumbnail?.url ||
          null;
        if (thumb) {
          return {
            thumbnail_url: thumb,
            title: data.livestream?.session_title,
            author: data.livestream?.channel?.user?.username || data.livestream?.channel?.slug,
          };
        }
      }
    }

    const clipMatch = parsed.pathname.match(/\/clips\/([A-Za-z0-9_-]+)/i);
    const clipId = clipMatch?.[1] || parsed.searchParams.get("clip");
    if (clipId) {
      const r = await fetchMediaUrl(`https://kick.com/api/v2/clips/${encodeURIComponent(clipId)}`, {
        headers,
        signal: AbortSignal.timeout(6000),
      }).catch(() => null);
      if (r?.ok) {
        const data = (await r.json()) as {
          clip?: { thumbnail_url?: string; title?: string; channel?: { username?: string; slug?: string } };
          thumbnail_url?: string;
        };
        const thumb = data.clip?.thumbnail_url || data.thumbnail_url || null;
        if (thumb) {
          return {
            thumbnail_url: thumb,
            title: data.clip?.title,
            author: data.clip?.channel?.username || data.clip?.channel?.slug,
          };
        }
      }
    }

    const chanMatch = parsed.pathname.match(/^\/([A-Za-z0-9_-]+)\/?$/);
    if (chanMatch && !["categories", "browse", "following", "transactions"].includes(chanMatch[1].toLowerCase())) {
      const r = await fetchMediaUrl(`https://kick.com/api/v2/channels/${encodeURIComponent(chanMatch[1])}`, {
        headers,
        signal: AbortSignal.timeout(6000),
      }).catch(() => null);
      if (r?.ok) {
        const data = (await r.json()) as {
          slug?: string;
          user?: { username?: string; profile_pic?: string };
          banner_image?: { url?: string };
          livestream?: { session_title?: string; is_live?: boolean; thumbnail?: { url?: string; src?: string } };
          previous_livestreams?: Array<{ thumbnail?: { src?: string; url?: string } }>;
        };
        const thumb =
          data.livestream?.thumbnail?.url ||
          data.livestream?.thumbnail?.src ||
          data.previous_livestreams?.[0]?.thumbnail?.src ||
          data.previous_livestreams?.[0]?.thumbnail?.url ||
          data.banner_image?.url ||
          data.user?.profile_pic ||
          null;
        if (thumb) {
          return {
            thumbnail_url: thumb,
            title: data.livestream?.session_title,
            author: data.user?.username || data.slug,
            is_live: Boolean(data.livestream?.is_live),
          };
        }
      }
    }

    const pageRes = await fetchMediaUrl(rawUrl, {
      headers: { ...headers, Accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(6000),
    }).catch(() => null);
    if (pageRes?.ok) {
      const html = await pageRes.text();
      const og =
        html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
      if (og?.[1] && /^https?:\/\//i.test(og[1])) {
        return { thumbnail_url: og[1] };
      }
    }
  } catch {
    // ignore Kick thumbnail fallback error
  }
  return { thumbnail_url: null };
}

interface YtDlpProbeResult {
  probe: MediaProbe | null;
  error?: string;
  notSupported?: boolean;
}

async function probeWithYtDlp(url: string, userId?: number): Promise<YtDlpProbeResult> {
  if (!(await hasYtDlp())) {
    return { probe: null, error: "yt-dlp is not installed on the server" };
  }
  const { hostname } = assertVideoSourceUrl(url);
  const isYouTube = isYouTubeHost(hostname);
  const pot = isYouTube ? await checkPotProvider() : undefined;
  const potUrl = pot?.available ? pot.url : undefined;
  const cookies = getMediaCookies(hostname, userId);
  const hasCookies = Boolean(cookies);

  const attempts: Array<{
    useCookies: boolean;
    potUrl?: string;
    ipv4?: boolean;
    extractorArgs?: string;
    impersonate?: string;
  }> = isYouTube
    ? potUrl
      ? [
          { useCookies: false, potUrl },
          { useCookies: false, potUrl, ipv4: true, extractorArgs: "youtube:player_client=mweb,tv_simply,web_safari" },
          ...(hasCookies ? [{ useCookies: true, potUrl, ipv4: true }] : []),
        ]
      : [{ useCookies: true }]
    : [{ useCookies: hasCookies }, { useCookies: hasCookies, impersonate: "chrome" }];

  // A full YouTube manifest can contain megabytes of signed subtitle URLs.
  const metadataArgs = isYouTube
    ? ["--print", "%(.{_type,title,uploader,channel,duration,height,thumbnail,is_live,format_id})j"]
    : ["--dump-single-json"];
  let lastErr = "";
  for (let i = 0; i < attempts.length; i++) {
    const att = attempts[i];
    try {
      const { stdout } = await withYtDlpArgs(att.useCookies ? cookies : undefined, {
        quiet: true, potUrl: att.potUrl, ipv4: att.ipv4,
        extractorArgs: att.extractorArgs, impersonate: att.impersonate,
      }, (baseArgs) => execFileAsync("yt-dlp", [...metadataArgs, "--no-download", ...baseArgs, "--", ytDlpVideoUrl(url)], {
        env: ytDlpEnv(),
        timeout: 25000,
        maxBuffer: 10 * 1024 * 1024,
      }));
      const info = JSON.parse(stdout) as {
        _type?: string;
        title?: string;
        uploader?: string;
        channel?: string;
        duration?: number;
        height?: number;
        thumbnail?: string;
        thumbnails?: Array<{ url?: string; width?: number; height?: number; preference?: number }>;
        is_live?: boolean;
        url?: string;
        manifest_url?: string;
        format_id?: string;
        formats?: unknown[];
        entries?: unknown[];
      };

      const hasPlayableMedia =
        Boolean(info.format_id) || Boolean(info.url) ||
        Boolean(info.manifest_url) ||
        (Array.isArray(info.formats) && info.formats.length > 0);
      if (info._type === "playlist" && !hasPlayableMedia) {
        return {
          probe: null,
          error: "Paste the direct link to a video or livestream, not a channel or playlist.",
          notSupported: true,
        };
      }

      const duration = Number(info.duration || 0);
      const thumb = info.thumbnail || pickBestThumbnail(info.thumbnails);
      return {
        probe: {
          title: info.title || url,
          author: info.uploader || info.channel || "External link",
          duration: duration > 0 ? Math.round(duration) : 0,
          duration_detected: duration > 0,
          resolution: info.height ? `${info.height}p` : null,
          thumbnail_url: thumb,
          is_live: Boolean(info.is_live),
        },
      };
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr || "";
      lastErr = lastLine(stderr) || (err instanceof Error ? err.message : String(err));
      log.warn("yt-dlp", "failed to read metadata", lastErr || err);

      // Don't burn attempts retrying clearly unsupported/missing URLs unless it's a 403/bot/auth challenge.
      const retryable =
        /HTTP Error 403|Forbidden|Cloudflare|impersonat|Sign in to confirm|not a bot|player response|cookies|login required|authentication/i.test(
          stderr + "\n" + lastErr
        );
      if (!retryable) break;
    }
  }

  const notSupported =
    /Unsupported URL|Unable to extract|No video formats found|HTTP Error 404|Video unavailable|is offline|not currently live|currently offline|does not exist|Private video/i.test(
      lastErr
    );
  return {
    probe: null,
    error: lastErr ? translateDownloadError(lastErr, isYouTube) : undefined,
    notSupported,
  };
}

async function probeDirectMediaUrl(url: string): Promise<MediaProbe | null> {
  const parsed = assertVideoSourceUrl(url);
  const isDirectFile = DIRECT_VIDEO_FILE_RE.test(parsed.pathname);
  try {
    const head = await fetchMediaUrl(url, {
      method: "HEAD",
      headers: { "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(5000),
    });
    const contentType = head.headers.get("content-type")?.toLowerCase() || "";
    if (!head.ok || !(contentType.startsWith("video/") || (isDirectFile && contentType.includes("octet-stream")))) {
      return null;
    }
    return {
      title: parsed.hostname + parsed.pathname,
      author: "External link",
      duration: 180,
      duration_detected: false,
      resolution: null,
      thumbnail_url: null,
    };
  } catch {
    return null;
  }
}

const verifiedProbeCache = new Map<string, { probe: MediaProbe; expiresAt: number }>();

function cacheProbe(userId: number | undefined, url: string, probe: MediaProbe): MediaProbe {
  const key = `${userId ?? 0}:${url}`;
  verifiedProbeCache.set(key, { probe, expiresAt: Date.now() + 10 * 60_000 });
  if (verifiedProbeCache.size > 300) {
    const firstKey = verifiedProbeCache.keys().next().value;
    if (firstKey) verifiedProbeCache.delete(firstKey);
  }
  return probe;
}

function finalizeProbeResult(url: string, probe: MediaProbe, userId?: number): MediaProbe {
  const out: MediaProbe = {
    ...probe,
    duration: probe.duration > 0 ? probe.duration : 180,
    thumbnail_proxy_url: probe.thumbnail_url ? getThumbnailProxyUrl(probe.thumbnail_url, url) : null,
  };
  return cacheProbe(userId, url, out);
}

export async function ensureSupportedVideoUrl(
  url: string,
  userId: number,
  clientMeta?: Partial<MediaProbe>
): Promise<MediaProbe> {
  assertValidVideoCandidateUrl(url);
  const cached = verifiedProbeCache.get(`${userId}:${url}`);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      ...cached.probe,
      ...(clientMeta?.title ? { title: clientMeta.title } : {}),
      ...(clientMeta?.author ? { author: clientMeta.author } : {}),
      ...(typeof clientMeta?.duration === "number" && clientMeta.duration > 0
        ? { duration: clientMeta.duration }
        : {}),
    };
  }
  return await probeUrlMetadata(url, userId);
}

export async function probeUrlMetadata(url: string, userId?: number): Promise<MediaProbe> {
  const parsed = assertValidVideoCandidateUrl(url);
  const ytId = extractYouTubeId(url);
  const isDirectVideoFile = /\.(mp4|mov|webm|mkv|m4v|m3u8|mpd)(\?|$)/i.test(url);

  const direct = await probeDirectMediaUrl(url);
  if (direct) {
    return finalizeProbeResult(url, direct, userId);
  }

  let title = parsed.hostname + parsed.pathname;
  let author = "External link";
  let duration = 0;
  let duration_detected = false;
  let thumbnail_url: string | null = ytId
    ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`
    : null;
  let resolution: string | null = null;
  let is_live = false;

  const ytDlpAvailable = await hasYtDlp();
  let ytDlpRes: YtDlpProbeResult = { probe: null };

  if (ytDlpAvailable) {
    ytDlpRes = await probeWithYtDlp(url, userId);
    if (ytDlpRes.probe) {
      title = ytDlpRes.probe.title || title;
      author = ytDlpRes.probe.author || author;
      if (ytDlpRes.probe.duration_detected && ytDlpRes.probe.duration > 0) {
        duration = ytDlpRes.probe.duration;
        duration_detected = true;
      }
      if (ytDlpRes.probe.resolution) resolution = ytDlpRes.probe.resolution;
      if (ytDlpRes.probe.thumbnail_url) thumbnail_url = ytDlpRes.probe.thumbnail_url;
      is_live = Boolean(ytDlpRes.probe.is_live);

      if (!thumbnail_url && /(?:^|\.)kick\.com$/i.test(parsed.hostname)) {
        const kickMeta = await fetchKickThumbnail(url);
        if (kickMeta.thumbnail_url) thumbnail_url = kickMeta.thumbnail_url;
      }

      return finalizeProbeResult(
        url,
        { title, author, duration, duration_detected, resolution, thumbnail_url, is_live },
        userId
      );
    }
  }

  if (ytId) {
    let oembedOk = false;
    try {
      const oe = await fetchMediaUrl(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
        { signal: AbortSignal.timeout(6000) }
      );
      if (oe.ok) {
        oembedOk = true;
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

    if (ytDlpRes.notSupported && !oembedOk && !duration_detected) {
      throw new UnsupportedVideoUrlError(ytDlpRes.error || "Video is unavailable or unsupported.");
    }
    if (!oembedOk && !duration_detected && title === parsed.hostname + parsed.pathname) {
      throw new UnsupportedVideoUrlError(ytDlpRes.error || "Video not found or unavailable.");
    }

    return finalizeProbeResult(
      url,
      { title, author, duration, duration_detected, resolution, thumbnail_url, is_live },
      userId
    );
  }

  throw new UnsupportedVideoUrlError(
    ytDlpAvailable
      ? ytDlpRes.error || "Unsupported URL or no video found at this link."
      : "Unsupported URL or video downloader is unavailable on this server."
  );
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
  target?: string,
  report?: (message: string, level: "info" | "warn") => void
): Promise<Transcript | null> {
  const ytId = extractYouTubeId(url);
  if (!ytId) return null;
  if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
  try {
    const cookieHeader = getYouTubeCookieHeader(userId);
    const html = await fetchYouTubeWatchHtml(ytId, userId, workerSignal, cookieHeader);
    let duration = html ? extractDurationFromWatchHtml(html) : 0;
    let tracks: Array<{ baseUrl?: string; languageCode?: string; kind?: string }> = [];

    if (html) {
      const parsedTracks = extractJsonArrayAfterKey(html, "captionTracks");
      if (parsedTracks) {
        tracks = parsedTracks as typeof tracks;
      }
    }

    if (!tracks.length) {
      const player = await fetchYouTubePlayerJson(ytId, userId, workerSignal, cookieHeader);
      if (player) {
        if (!duration && player.duration > 0) duration = player.duration;
        if (player.captionTracks?.length) tracks = player.captionTracks;
      }
    }
    if (!tracks.length) return null;

    const track =
      tracks.find(t => matchesCaptionLanguage(t.languageCode, target) && t.kind !== "asr") ||
      tracks.find(t => matchesCaptionLanguage(t.languageCode, target));

    if (!track?.baseUrl || !isYouTubeHost(assertVideoSourceUrl(track.baseUrl).hostname)) return null;

    const capCombo = combineAbortSignals(AbortSignal.timeout(8000), workerSignal);
    const captionUrl = new URL(track.baseUrl);
    captionUrl.searchParams.set("fmt", "json3");
    const capRes = await fetchMediaUrl(captionUrl.toString(), {
      headers: {
        Cookie: cookieHeader,
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      },
      signal: capCombo.signal,
    }).finally(() => capCombo.cleanup());
    if (!capRes.ok) {
      await capRes.body?.cancel();
      report?.(`Caption download failed (${track.languageCode}): HTTP ${capRes.status}`, "warn");
      return null;
    }
    const xml = await capRes.text();
    const json3 = parseYouTubeJson3(xml, track.languageCode || "und", duration);
    if (json3) {
      report?.(`Loaded YouTube caption track ${track.languageCode} (json3)`, "info");
      return { ...json3, shareable: cookieHeader === youtubeConsentCookies };
    }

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

    if (!segments.length) {
      report?.(`Caption download failed (${track.languageCode}): no readable timed text`, "warn");
      return null;
    }
    return {
      language: track.languageCode || "und",
      duration: duration || segments[segments.length - 1].end,
      source: "youtube",
      caption_format: xml.includes("<p ") ? "srv3" : "srv1",
      shareable: cookieHeader === youtubeConsentCookies,
      segments,
    };
  } catch (err) {
    if (isShutdownError(err) || workerSignal?.aborted || shuttingDown) {
      throw new ShutdownInterruptedError();
    }
    report?.(`YouTube player caption lookup failed: ${err instanceof Error ? err.name : "request failed"}`, "warn");
    return null;
  }
}

async function isValidLocalMedia(filePath: string, expectedDuration?: number): Promise<boolean> {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 2048) return false;
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", ...LOCAL_MEDIA_INPUT, filePath],
      { timeout: 10000 }
    );
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string }>;
    };
    const streams = parsed?.streams || [];
    const dur = Number(parsed?.format?.duration || 0);
    if (expectedDuration !== undefined) {
      return streams.some((stream) => stream.codec_type === "video") && Math.abs(dur - expectedDuration) <= 1;
    }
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
  audioLanguage?: string;
}> {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      ...LOCAL_MEDIA_INPUT,
      filePath,
    ], { timeout: 10_000 });
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; height?: number; tags?: { language?: string } }>;
    };
    const streams = parsed.streams ?? [];
    if (!streams.some((stream) => stream.codec_type === "audio" || stream.codec_type === "video")) {
      throw new Error("No playable media streams");
    }
    const duration = Number(parsed.format?.duration || 0);
    const height = streams.find((stream) => stream.codec_type === "video")?.height;
    const tag = streams.find(stream => stream.codec_type === "audio")?.tags?.language;
    let audioLanguage: string | undefined;
    if (tag && tag !== "und") {
      try { audioLanguage = Intl.getCanonicalLocales(tag)[0]; } catch { /* Unrecognized media tag */ }
    }
    return { duration: Number.isFinite(duration) && duration > 0 ? duration : 60,
      resolution: height ? `${height}p` : null, audioLanguage };
  } catch {
    throw new Error("Unsupported or invalid media file.");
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
      ...LOCAL_MEDIA_INPUT,
      "-i",
      videoPath,
      "-frames:v",
      "1",
      "-vf",
      "scale=640:-2",
      thumbPath,
    ], { timeout: 15_000 });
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
  if (job && db.jobs.get(job.id)?.status === "cancelled") return;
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
const jobDownloadTelemetry = new Map<
  string,
  { startedAt: number; frac: number; etaSec?: number }
>();

export function skipTranscription(videoId: string, userId: number): { skipped: boolean; status: string } {
  const video = db.videos.get(videoId);
  if (!video || video.user_id !== userId) throw new Error("video not found");
  return transaction(() => {
    video.options = { ...(video.options || {}), skip_transcription: true, force_whisper: false };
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
  const whisperAvailable = await hasWhisper();
  if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
  if (!whisperAvailable) {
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
  let queuedLogged = false;
  syncConcurrencyFromSettings();
  try {
    const transcript = await transcribeWithWhisper(mediaPath, duration, {
      queueId: video?.id || job.id,
      language,
      initialPrompt: buildWhisperInitialPrompt(video),
      signal: controller.signal,
      onQueueChange: (position, totalWaiting) => {
        if (entry.skipped || workerSignal?.aborted || shuttingDown) return;
        if (video) {
          video.status = "queued";
          video.resume_stage = "transcribing";
          db.videos.update(video);
        }
        job.status = "queued";
        setJob(
          job,
          Math.max(job.progress || 50, 50),
          position > 0
            ? `queued for transcription (position ${position} of ${totalWaiting})`
            : "queued for transcription"
        );
        if (!queuedLogged) {
          queuedLogged = true;
          appendLog(
            video,
            job,
            "transcribe",
            `Waiting in transcription queue (position ${position} of ${totalWaiting})`,
            "info"
          );
        }
      },
      onStage: (stage) => {
        if (entry.skipped || workerSignal?.aborted || shuttingDown) return;
        if (video && video.status !== "transcribing") {
          video.status = "transcribing";
          video.resume_stage = "transcribing";
          db.videos.update(video);
        }
        if (job.status !== "running") {
          job.status = "running";
        }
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
  if (db.jobs.get(job.id)?.status === "cancelled") return;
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
  if (!job || entityStatus === "queued" || job.status === "queued") return null;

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
  const dlTel = jobDownloadTelemetry.get(job.id);
  if (dlTel && entityStatus === "downloading") {
    const trEst = hasWhisperCached() ? Math.min(360, Math.max(12, Math.round(dur * 0.25))) : 8;
    const postDlEst = trEst + 6;
    const dlElapsed = Math.max(1, now() - dlTel.startedAt);
    const dlRem =
      typeof dlTel.etaSec === "number" && dlTel.etaSec > 0
        ? dlTel.etaSec
        : dlTel.frac >= 0.02
          ? Math.round((dlElapsed * (1 - dlTel.frac)) / dlTel.frac)
          : Math.min(45, Math.max(8, Math.round(dur * 0.08)));
    return Math.max(2, Math.min(900, Math.round(dlRem + postDlEst)));
  }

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

const INTERNAL_TOOL_PATTERN =
  /(yt-dlp|faster-whisper|whisper|bgutil|ffprobe|ffmpeg|opencv|POT provider|ENOENT|EACCES|spawn |\/tmp\/|\/app\/|cookies_u\d+|Traceback \(most recent call last\)|ModuleNotFoundError|API_KEY_INVALID|API key not valid)/i;

export function sanitizeMessageForUser(msg: string | null | undefined): string | null {
  if (!msg) return null;
  let s = String(msg).trim();
  if (!s) return null;
  s = s.replace(/\s*\(Whisper\)/gi, "");
  if (/^selecting clips with .+$/i.test(s)) return "selecting best clips";
  if (/^fetching YouTube captions$/i.test(s)) return "fetching captions";
  if (/^YouTube captions loaded$/i.test(s)) return "captions loaded";
  if (/^resuming download after server restart$/i.test(s)) return "resuming download";
  if (/^resuming transcription after server restart$/i.test(s)) return "resuming transcription";
  if (/^resuming clip selection after server restart$/i.test(s)) return "resuming clip selection";
  if (/^paused for server update; will resume on startup$/i.test(s)) return "queued";
  if (INTERNAL_TOOL_PATTERN.test(s)) return "processing";
  return s;
}

export function sanitizeErrorForUser(err: string | null | undefined): string | null {
  if (!err) return null;
  const s = String(err).trim();
  if (!s) return null;
  if (/^Could not download video:/i.test(s)) return "Could not download video.";
  if (/^local transcription failed:/i.test(s)) return "Audio transcription failed.";
  if (/^ffmpeg failed:/i.test(s)) return "Video processing failed.";
  if (/^failed to extract audio:/i.test(s)) return "Audio extraction failed.";
  if (INTERNAL_TOOL_PATTERN.test(s)) return "Processing failed on server.";
  return s;
}

export function sanitizeWarningForUser(warn: string | null | undefined): string | null {
  if (!warn) return null;
  const parts = String(warn)
    .replace(
      /(^| · )(?:(?! · )[\s\S])+? failed \([\s\S]*?\); generated clips using automatic mode\.(?= · |$)/gi,
      "$1AI could not generate clips. Clips were generated automatically."
    )
    .split(" · ")
    .map((part) => {
      const p = part.trim();
      if (!p) return null;
      if (/^local transcription failed:/i.test(p)) {
        return /using YouTube captions/i.test(p)
          ? "Captions loaded automatically."
          : "Audio transcription failed.";
      }
      if (/video file missing on disk after server restart/i.test(p)) {
        return "Original video is unavailable on the server; import it again.";
      }
      if (INTERNAL_TOOL_PATTERN.test(p)) return "Automatic processing warning.";
      return p;
    })
    .filter((p): p is string => Boolean(p));
  return parts.length ? parts.join(" · ") : null;
}

export function getRenderWarnings(render: Render, includeDetails: boolean): string[] {
  const warnings = render.warnings ?? [];
  if (includeDetails) return warnings;
  return [...new Set(warnings.map((warning) =>
    /^smart_framing (?:indisponível|unavailable):/i.test(warning.trim())
      ? "Smart framing was unavailable. The clip was rendered with standard framing."
      : "Automatic processing warning."
  ))];
}

export function getAiGenerationError(error: string | null, includeDetails: boolean): string | null {
  return error && !includeDetails ? "AI could not generate clips." : error;
}

export function buildGenericVideoLogs(video: Video, job?: Job): JobLogEntry[] {
  const baseTs = job?.created_at ?? video.created_at;
  const logs: JobLogEntry[] = [
    { ts: baseTs, step: "probe", level: "info", text: "Analysis started" },
  ];

  if (video.has_real_media) {
    const cacheHit = video.logs?.some((entry) => entry.text === "Reused cached source media");
    logs.push({ ts: baseTs + 1, step: "download", level: "info", text: cacheHit ? "Reused cached source media" : "Video media ready" });
  } else if (video.status === "queued") {
    const qInfo = getVideoQueueInfo(video);
    logs.push({
      ts: baseTs + 1,
      step: "download",
      level: "info",
      text: qInfo.queue_position
        ? `Queued for download (position ${qInfo.queue_position} of ${qInfo.queue_total})`
        : "Waiting in download queue...",
    });
  } else if (video.status === "downloading") {
    logs.push({ ts: baseTs + 1, step: "download", level: "info", text: sanitizeMessageForUser(job?.message) || "Obtaining video media..." });
  } else if (video.status === "failed" && !video.has_real_media) {
    logs.push({
      ts: job?.updated_at ?? baseTs + 1,
      step: "download",
      level: "error",
      text: "Failed to obtain video media",
    });
  }

  const cacheMiss = video.logs?.find((entry) => entry.text === "No reusable video in cache; downloading from source");
  if (cacheMiss) logs.push(cacheMiss);

  const tr = db.transcripts.get(video.id);
  if (video.status === "queued" && video.has_real_media) {
    const qInfo = getVideoQueueInfo(video);
    logs.push({
      ts: baseTs + 2,
      step: "transcribe",
      level: "info",
      text: qInfo.queue_position
        ? `Queued for transcription (position ${qInfo.queue_position} of ${qInfo.queue_total})`
        : "Waiting in transcription queue...",
    });
  } else if (video.status === "transcribing") {
    logs.push({ ts: baseTs + 2, step: "transcribe", level: "info", text: "Processing audio and captions..." });
  } else if (video.options?.skip_transcription) {
    logs.push({ ts: baseTs + 2, step: "transcribe", level: "info", text: "Transcription skipped" });
  } else if (tr && tr.segments.length > 0) {
    const cacheHit = video.logs?.some((entry) => entry.text === "Reused cached transcript");
    logs.push({ ts: baseTs + 2, step: "transcribe", level: "info", text: cacheHit ? "Reused cached transcript" : "Transcript ready" });
  } else if (["selecting", "ready", "draft"].includes(video.status)) {
    logs.push({ ts: baseTs + 2, step: "transcribe", level: "warn", text: "Continuing without transcript" });
  }

  if (video.status === "selecting") {
    logs.push({ ts: baseTs + 3, step: "select", level: "info", text: "Selecting best clips..." });
  } else if (video.status === "ready") {
    logs.push({ ts: baseTs + 3, step: "select", level: "info", text: "Clip selection completed" });
  }

  const endTs = Math.max(baseTs + 4, job?.updated_at ?? baseTs + 4);
  if (video.status === "ready") {
    logs.push({ ts: endTs, step: "done", level: "info", text: "Ready" });
  } else if (video.status === "draft") {
    logs.push({ ts: endTs, step: "done", level: "info", text: "Draft saved" });
  } else if (video.status === "failed") {
    logs.push({
      ts: endTs,
      step: "error",
      level: "error",
      text: sanitizeErrorForUser(video.error) || "Processing failed",
    });
  }

  return logs;
}

export function sanitizeVideoForUser(
  v: Video,
  includeDetails: boolean,
  latestJob?: Job
): Video & {
  has_thumbnail: boolean;
  thumbnail_proxy_url: string | null;
  queue_position: number | null;
  queue_total: number;
  queue_stage: "download" | "transcribe" | null;
} {
  const has_thumbnail = Boolean(v.thumbnail_path);
  const thumbnail_proxy_url =
    !has_thumbnail && v.thumbnail_url ? getThumbnailProxyUrl(v.thumbnail_url, v.source_url) : null;
  const queueInfo = getVideoQueueInfo(v);
  if (includeDetails) {
    return { ...v, has_thumbnail, thumbnail_proxy_url, ...queueInfo };
  }
  return {
    ...v,
    path: null,
    thumbnail_path: null,
    has_thumbnail,
    thumbnail_proxy_url,
    ...queueInfo,
    error: sanitizeErrorForUser(v.error),
    error_detail: null,
    warning: sanitizeWarningForUser(v.warning),
    logs: buildGenericVideoLogs(v, latestJob),
  };
}

export function sanitizeRenderForUser<T extends Render>(
  r: T,
  includeDetails: boolean
): T & { queue_position: number | null; queue_total: number; queue_stage: "render" | null } {
  const queueInfo = getRenderQueueInfo(r);
  const prog = getRenderProgressInfo(r, includeDetails);
  if (includeDetails) {
    return { ...r, ...queueInfo, progress: prog.progress, message: prog.message, estimated_remaining_seconds: prog.estimated_remaining_seconds };
  }
  return {
    ...r,
    path: null,
    error: sanitizeErrorForUser(r.error),
    warnings: getRenderWarnings(r, includeDetails),
    ...queueInfo,
    progress: prog.progress,
    message: prog.message,
    estimated_remaining_seconds: prog.estimated_remaining_seconds,
  };
}

export function getVideoProgressInfo(v: Video, includeDetails = false): {
  progress: number;
  message: string | null;
  job_id: string | null;
  job_status: string | null;
  elapsed_seconds: number;
  estimated_remaining_seconds: number | null;
  queue_position: number | null;
  queue_total: number;
  queue_stage: "download" | "transcribe" | null;
} {
  const job = (v.active_job_id && db.jobs.get(v.active_job_id)) || findLatestVideoJob(v.id);
  const queueInfo = getVideoQueueInfo(v);
  const terminal = v.status === "ready" || v.status === "draft" || v.status === "failed";
  const progress = terminal
    ? v.status === "failed"
      ? (job?.progress ?? 0)
      : 100
    : (job?.progress ?? (v.status === "queued" ? 10 : v.status === "downloading" ? 25 : v.status === "transcribing" ? 55 : 85));
  const rawMessage =
    v.status === "queued" && queueInfo.queue_position
      ? `queued for ${queueInfo.queue_stage === "transcribe" ? "transcription" : "download"} (position ${queueInfo.queue_position} of ${queueInfo.queue_total})`
      : job?.message ?? (v.status === "ready" ? "ready" : v.status === "draft" ? "draft saved for MCP" : null);
  const message = includeDetails ? rawMessage : sanitizeMessageForUser(rawMessage);
  const elapsed = Math.max(0, (terminal && job ? job.updated_at : now()) - (job?.created_at ?? v.created_at));
  return {
    progress,
    message,
    job_id: job?.id ?? null,
    job_status: job?.status ?? null,
    elapsed_seconds: elapsed,
    estimated_remaining_seconds: estimateJobEtaSeconds(job, v.duration, v.status),
    ...queueInfo,
  };
}

export function getRenderProgressInfo(
  r: {
    id: string;
    status: string;
    duration: number | null;
    job_id?: string | null;
    created_at: number;
  },
  includeDetails = false
): {
  progress: number;
  message: string | null;
  job_id: string | null;
  job_status: string | null;
  elapsed_seconds: number;
  estimated_remaining_seconds: number | null;
  queue_position: number | null;
  queue_total: number;
  queue_stage: "render" | null;
} {
  const job = (r.job_id && db.jobs.get(r.job_id)) || findRenderJob(r.id);
  const queueInfo = getRenderQueueInfo(r);
  const terminal = r.status === "completed" || r.status === "failed";
  const progress =
    r.status === "completed"
      ? 100
      : r.status === "failed"
        ? (job?.progress ?? 0)
        : (job?.progress ?? (r.status === "processing" ? 35 : 10));
  const rawMessage =
    r.status === "queued" && queueInfo.queue_position
      ? `queued for render (position ${queueInfo.queue_position} of ${queueInfo.queue_total})`
      : job?.message ?? (r.status === "completed" ? "ready" : r.status === "failed" ? "failed" : r.status === "queued" ? "queued for render" : "rendering");
  const message = includeDetails ? rawMessage : sanitizeMessageForUser(rawMessage);
  const elapsed = Math.max(0, (terminal && job ? job.updated_at : now()) - (job?.created_at ?? r.created_at));
  return {
    progress,
    message,
    job_id: job?.id ?? null,
    job_status: job?.status ?? null,
    elapsed_seconds: elapsed,
    estimated_remaining_seconds: estimateJobEtaSeconds(job, r.duration, r.status),
    ...queueInfo,
  };
}

export function getJobSnapshot(
  jobId: string,
  userId: number,
  reqOrigin?: string,
  includeDetails = isAdmin(userId)
): Record<string, unknown> {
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
  let queueInfo: { queue_position: number | null; queue_total: number; queue_stage: "download" | "transcribe" | "render" | null } = {
    queue_position: null,
    queue_total: 0,
    queue_stage: null,
  };
  let liveRawMessage: string | null = job.message;

  if (payload.video_id) {
    const v = db.videos.get(payload.video_id);
    if (v && v.user_id === userId) {
      mediaDur = v.duration;
      entityStatus = v.status;
      queueInfo = getVideoQueueInfo(v);
      if (v.status === "queued" && queueInfo.queue_position) {
        liveRawMessage = `queued for ${queueInfo.queue_stage === "transcribe" ? "transcription" : "download"} (position ${queueInfo.queue_position} of ${queueInfo.queue_total})`;
      }
      videoSummary = {
        video_id: v.id,
        title: v.title,
        status: v.status,
        analysis_engine: resolveAnalysisEngine(v),
        ...videoLanguageInfo(v, includeDetails),
        clips_count: listClips(v.id).length,
        has_real_media: v.has_real_media,
        ...queueInfo,
        error: includeDetails ? v.error : sanitizeErrorForUser(v.error),
        error_detail: includeDetails ? (v.error_detail ?? null) : null,
        warning: includeDetails ? (v.warning ?? null) : sanitizeWarningForUser(v.warning),
      };
    }
  }

  if (payload.render_id) {
    const r = db.renders.get(payload.render_id);
    if (r) {
      const c = db.clips.get(r.clip_id);
      mediaDur = r.duration ?? (c ? c.end - c.start : null);
      entityStatus = r.status;
      queueInfo = getRenderQueueInfo(r);
      if (r.status === "queued" && queueInfo.queue_position) {
        liveRawMessage = `queued for render (position ${queueInfo.queue_position} of ${queueInfo.queue_total})`;
      }
      renderSummary = {
        render_id: r.id,
        clip_id: r.clip_id,
        clip_title: c?.title ?? null,
        status: r.status,
        duration: r.duration,
        size: r.size,
        ...queueInfo,
        error: includeDetails ? r.error : sanitizeErrorForUser(r.error),
        warnings: getRenderWarnings(r, includeDetails),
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
    message: includeDetails ? liveRawMessage : sanitizeMessageForUser(liveRawMessage),
    ...queueInfo,
    error: includeDetails ? job.error : sanitizeErrorForUser(job.error),
    error_detail: includeDetails ? (job.error_detail ?? null) : null,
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

  const includeDetails = isAdmin(userId);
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
    const p = getVideoProgressInfo(v, includeDetails);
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
        ...videoLanguageInfo(v, includeDetails),
        clips_count: listClips(v.id).length,
        has_real_media: v.has_real_media,
        error: includeDetails ? v.error : sanitizeErrorForUser(v.error),
        error_detail: includeDetails ? (v.error_detail ?? null) : null,
        warning: includeDetails ? (v.warning ?? null) : sanitizeWarningForUser(v.warning),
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
  const language = video?.options.caption_language || video?.audio_language;
  const report = (message: string, level: "info" | "warn") => appendLog(video, job, "transcribe", message, level);
  const downloaded = await downloadSubsWithYtDlp(captions.url, captions.dir, duration, captions.userId, workerSignal,
    language === "und" ? undefined : language, report);
  if (downloaded || !language || language === "und") return downloaded;
  return fetchYouTubeTranscript(captions.url, captions.userId, workerSignal, language, report);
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
  const forceWhisper = video?.options.force_whisper === true;
  if (forceWhisper) appendLog(video, job, "transcribe", "Using local Whisper as requested", "info");
  if (captions && isYouTube && !forceWhisper) {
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
    appendLog(video, job, "transcribe", "Falling back to local Whisper for the downloaded audio", "info");
  }

  if (!forceWhisper && !isYouTube && video?.options.caption_language) {
    const embedded = await embeddedCaptions(mediaPath, video.options.caption_language, duration, workerSignal);
    if (embedded) return localizeCaptions(video, { ...embedded, shareable: true });
  }
  const range: [number, number] = video?.options?.save_as_draft ? [52, 96] : [52, 84];
  const language = isYouTube ? video?.audio_language?.split("-")[0] : undefined;
  const w = await runWhisper(mediaPath, duration, job, language === "und" ? undefined : language, video, range, workerSignal);
  if (w.skipped || (video && db.videos.get(video.id)?.options.skip_transcription)) {
    return { transcript: { language: "und", duration, source: "none", segments: [] }, warning: null };
  }
  if (w.transcript) {
    const transcript = { ...w.transcript, shareable: true };
    return video ? localizeCaptions(video, transcript) : { transcript, warning: null };
  }

  if (workerSignal?.aborted || shuttingDown) {
    throw new ShutdownInterruptedError();
  }
  const warning = `local transcription failed: ${w.error}`;
  if (captions && !isYouTube && !forceWhisper) {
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
 * Apply word and phrase replacements to the transcript while preserving
 * the original word-level timestamps generated by Whisper as much as possible.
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

export async function fetchSafeImageBuffer(
  url: string,
  refererUrl?: string
): Promise<{ buf: Buffer; contentType: string } | null> {
  try {
    assertSafeExternalUrl(url);
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_UA,
      Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    };
    if (refererUrl) {
      try {
        const refOrigin = assertSafeExternalUrl(refererUrl).origin;
        headers.Referer = `${refOrigin}/`;
      } catch {
        // ignore invalid referer
      }
    } else if (/kick\.com$/i.test(new URL(url).hostname)) {
      headers.Referer = "https://kick.com/";
    }
    const res = await fetchMediaUrl(url, {
      headers,
      signal: AbortSignal.timeout(7000),
    });
    const maxBytes = 5 * 1024 * 1024;
    const rawCt = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!res.ok || !res.body || Number(res.headers.get("content-length") || 0) > maxBytes) {
      await res.body?.cancel();
      return null;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    if (size < 300) return null;
    const buf = Buffer.concat(chunks, size);
    const detectedCt =
      buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP"
        ? "image/webp"
        : buf[0] === 0x89 && buf[1] === 0x50
          ? "image/png"
          : buf[0] === 0xff && buf[1] === 0xd8
            ? "image/jpeg"
            : ["image/avif", "image/gif", "image/apng", "image/webp", "image/png", "image/jpeg"].includes(rawCt)
              ? rawCt
              : "";
    if (!detectedCt) return null;
    return { buf, contentType: detectedCt };
  } catch {
    return null;
  }
}

export async function downloadThumbnail(
  url: string | null,
  destPath: string,
  refererUrl?: string
): Promise<boolean> {
  if (!url) return false;
  const img = await fetchSafeImageBuffer(url, refererUrl);
  if (!img) return false;
  try {
    fs.writeFileSync(destPath, img.buf);
    return true;
  } catch {
    return false;
  }
}

async function tryDownloadDirectMedia(
  url: string,
  destPath: string,
  workerSignal?: AbortSignal,
  onProgress?: (pct: number, etaSec?: number) => void
): Promise<boolean> {
  if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
  const partPath = `${destPath}.part`;
  let outStream: fs.WriteStream | null = null;
  try {
    const parsed = assertVideoSourceUrl(url);
    if (isPlatformVideoUrl(parsed) && !DIRECT_VIDEO_FILE_RE.test(parsed.pathname)) return false;
    const headCombo = combineAbortSignals(AbortSignal.timeout(5000), workerSignal);
    const head = await fetchMediaUrl(url, {
      method: "HEAD",
      headers: { "User-Agent": BROWSER_UA },
      signal: headCombo.signal,
    })
      .catch(() => null)
      .finally(() => headCombo.cleanup());
    if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
    const ct = (head?.headers.get("content-type") || "").toLowerCase();
    const isMediaUrl =
      ct.startsWith("video/") || DIRECT_VIDEO_FILE_RE.test(parsed.pathname);
    if (!isMediaUrl) return false;

    const dlCombo = combineAbortSignals(AbortSignal.timeout(120_000), workerSignal);
    const res = await fetchMediaUrl(url, {
      headers: { "User-Agent": BROWSER_UA },
      signal: dlCombo.signal,
    });
    try {
      if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        return false;
      }
      const len = Number(res.headers.get("content-length") || 0);
      const maxBytes = 200 * 1024 * 1024;
      if (len > maxBytes) {
        await res.body.cancel();
        return false;
      }

      outStream = fs.createWriteStream(partPath);
      const reader = res.body.getReader();
      let received = 0;
      const startedMs = Date.now();
      while (true) {
        if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        received += value.byteLength;
        if (received > maxBytes) {
          await reader.cancel().catch(() => {});
          return false;
        }
        await new Promise<void>((resolve, reject) => {
          outStream!.write(value, (err) => (err ? reject(err) : resolve()));
        });
        if (len > 0 && onProgress) {
          const pct = Math.min(99, (received / len) * 100);
          const elapsedSec = Math.max(0.5, (Date.now() - startedMs) / 1000);
          const etaSec = pct >= 2 ? Math.round((elapsedSec * (100 - pct)) / pct) : undefined;
          onProgress(pct, etaSec);
        }
      }
      await new Promise<void>((resolve, reject) => {
        outStream!.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
      outStream = null;
      if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
      if (!(await isValidLocalMedia(partPath))) return false;
      fs.renameSync(partPath, destPath);
      onProgress?.(100, 0);
      return true;
    } finally {
      dlCombo.cleanup();
    }
  } catch (err) {
    if (isShutdownError(err) || workerSignal?.aborted || shuttingDown) {
      throw new ShutdownInterruptedError();
    }
    return false;
  } finally {
    outStream?.destroy();
    fs.rmSync(partPath, { force: true });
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
    const base = path.basename(filePath);
    const langMatch = base.match(/\.([a-zA-Z0-9-]+)\.(json3|srv1|vtt|srt)$/i);
    const language = langMatch?.[1].replace(/-orig$/, "") || "und";
    if (ext === ".json3") return parseYouTubeJson3(raw, language, fallbackDuration);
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
    return {
      language,
      duration: Math.max(fallbackDuration || 0, segments[segments.length - 1].end),
      source: "youtube",
      caption_format: ext.slice(1),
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
      "-show_entries", "stream=index:stream_tags=language", "-of", "json", ...LOCAL_MEDIA_INPUT, media], { timeout: 15000, signal });
    const streams: { index: number; tags?: { language?: string } }[] = JSON.parse(probe.stdout).streams ?? [];
    const candidates = streams.map(stream => {
      let language = "und";
      try { language = Intl.getCanonicalLocales(stream.tags?.language ?? "und")[0]; } catch { /* Missing or invalid tag */ }
      return { index: stream.index, language };
    }).sort((a, b) => Number(matchesCaptionLanguage(b.language, target)) - Number(matchesCaptionLanguage(a.language, target)));
    for (const stream of candidates) {
      const file = path.join(dir, "subs." + stream.language + ".srt");
      try {
        await execFileAsync("ffmpeg", ["-v", "error", "-y", ...LOCAL_MEDIA_INPUT, "-i", media, "-map", "0:" + stream.index, file], { timeout: 60000, signal });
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

function captionFailure(error: unknown): string {
  const err = error as { stderr?: string; code?: string; killed?: boolean };
  return (err.killed ? "yt-dlp timed out" : ytDlpDownloadReason("", err.stderr || "") || err.code || "yt-dlp failed")
    .replace(/https?:\/\/\S+/g, "[URL]").slice(0, 400);
}

async function downloadSubsWithYtDlp(
  url: string,
  vDir: string,
  fallbackDuration: number,
  userId?: number,
  workerSignal?: AbortSignal,
  target?: string,
  report?: (message: string, level: "info" | "warn") => void
): Promise<Transcript | null> {
  if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
  if (!(await hasYtDlp())) {
    report?.("Caption lookup failed: yt-dlp is unavailable", "warn");
    return null;
  }
  const { hostname } = assertVideoSourceUrl(url);
  const isYouTube = isYouTubeHost(hostname);
  const pot = isYouTube ? await checkPotProvider() : undefined;
  const potUrl = pot?.available ? pot.url : undefined;
  const cookies = getMediaCookies(hostname, userId);
  const hasCookies = Boolean(cookies);
  const strategies: Array<{ useCookies: boolean; extractorArgs?: string; potUrl?: string; ipv4?: boolean }> = potUrl
    ? [{ useCookies: false, potUrl }]
    : [{ useCookies: hasCookies }];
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
        const transcript = await withYtDlpArgs(strat.useCookies ? cookies : undefined, {
          extractorArgs: strat.extractorArgs, potUrl: strat.potUrl, ipv4: strat.ipv4,
        }, async (baseArgs) => {
          const run = (args: string[]) => execFileAsync("yt-dlp", [...args, ...baseArgs, "--", ytDlpVideoUrl(url)],
            { env: ytDlpEnv(), timeout: 60_000, maxBuffer: 5 * 1024 * 1024, signal: workerSignal });
          let tracks = [{ tag: "pt.*,en.*,es.*", automatic: false }];
          if (isYouTube) {
            const { stdout, stderr } = await run(["--skip-download", "--print", "MANUAL=%(subtitles|)l",
              "--print", "AUTO=%(automatic_captions|)l"]);
            if (!/^MANUAL=/m.test(stdout) || !/^AUTO=/m.test(stdout)) {
              report?.("Caption lookup failed: yt-dlp did not return the track list", "warn");
              return null;
            }
            const tags = (key: string) => stdout.split("\n").find(line => line.startsWith(key))
              ?.slice(key.length).trim().split(", ").filter(Boolean) ?? [];
            const automatic = tags("AUTO=");
            tracks = youtubeCaptionTracks(tags("MANUAL="), automatic, target);
            if (!tracks.length) {
              const warning = stderr.split("\n").find(line => /^(WARNING|ERROR):.*(?:subtitle|caption|429|403|timed out)/i.test(line));
              if (warning) report?.(`Caption lookup incomplete: ${captionFailure({ stderr: warning })}`, "warn");
              else if (!target && (automatic.length || tags("MANUAL=").length)) report?.("Could not identify the original caption language", "warn");
              else report?.(`No matching YouTube caption track (language=${target || "original"})`, "info");
            }
          }
          for (const track of tracks) {
            cleanupSubs();
            const flags = isYouTube
              ? [track.automatic ? "--write-auto-subs" : "--write-subs"]
              : ["--write-subs", "--write-auto-subs"];
            let failure: string | undefined;
            try {
              await run(["--skip-download", ...flags, "--sub-langs", track.tag, "--sub-format", isYouTube ? "json3/srv1/vtt/srt" : "srv1/vtt/srt", "-o", outTpl]);
            } catch (err) {
              workerSignal?.throwIfAborted();
              failure = captionFailure(err);
            }
            // A multi-track download can leave a usable file before a later track fails.
            const files = fs.readdirSync(subtitleDir).filter(file => /^subs\..+\.(json3|srv1|vtt|srt)$/i.test(file));
            if (!isYouTube) {
              const rank = (file: string) => file.startsWith("subs.pt") ? 0 : file.startsWith("subs.en") ? 1 : 2;
              files.sort((a, b) => rank(a) - rank(b));
            }
            for (const file of files) {
              if (isYouTube && file.split(".")[1] !== track.tag) continue;
              const tr = parseSubtitleFileToTranscript(path.join(subtitleDir, file), fallbackDuration);
              if (tr) {
                report?.(`Loaded ${track.automatic ? "automatic" : "manual"} caption track ${track.tag} (${tr.caption_format})`, "info");
                return { ...tr, shareable: !(strat.useCookies && hasCookies) };
              }
            }
            const message = `Caption download failed (${track.tag}): ${failure || "no readable subtitle file"}`;
            if (report) report(message, "warn");
            else log.warn("captions", message);
          }
          return null;
        });
        if (transcript) return transcript;
      } catch (err) {
        if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
        const message = `Caption lookup failed: ${captionFailure(err)}`;
        if (report) report(message, "warn");
        else log.warn("captions", message);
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

const DOWNLOAD_SIZE_RE = /File is larger than max-filesize/i;
const DOWNLOAD_TIMEOUT_MESSAGE = "The download exceeded the server time limit.";

export function translateDownloadError(raw: string, isYouTube = true): string {
  const txt = String(raw || "").replace(/\s+/g, " ").trim();
  if (!txt) return "Could not download video: unknown error.";
  if (/^yt-dlp timed out after \d+s$/i.test(txt)) return DOWNLOAD_TIMEOUT_MESSAGE;
  if (/No space left on device|Disk quota exceeded/i.test(txt)) {
    return "The server ran out of space while downloading the video.";
  }
  if (/Private video|This video is private/i.test(txt)) {
    return "Private video — cannot download without authorized access.";
  }
  if (/members-only|Join this channel/i.test(txt)) {
    return "Members-only video — configure cookies.txt from an account with access.";
  }
  if (!isYouTube && /\[(Douyin|Ixigua)\].*cookies.*needed/i.test(txt)) {
    return "This video source needs fresh cookies. Upload a Netscape cookies.txt file in Settings > Cookies.";
  }
  if (/Sign in to confirm your age|age-restricted|confirm your age/i.test(txt)) {
    return "Age-restricted video — configure cookies.txt in Settings > Cookies.";
  }
  if (/Sign in to confirm|not a bot|Use --cookies/i.test(txt)) {
    return "YouTube required sign-in/anti-bot verification — configure or update your cookies.txt in Settings.";
  }
  if (/not available in your country|unavailable in your country|geo-restricted|blocked it in your country/i.test(txt)) {
    return "Video is blocked in the server region.";
  }
  if (/is offline|not currently live|currently offline|not live/i.test(txt)) {
    return "This channel or livestream is currently offline.";
  }
  if (/HTTP (?:Error )?404|404:? Not Found/i.test(txt)) {
    return "Video not found (HTTP 404). Check that the URL is valid.";
  }
  if (/Video unavailable|This video is unavailable|has been removed|terminated/i.test(txt)) {
    return "Video is unavailable or was removed on the source platform.";
  }
  if (/HTTP (?:Error )?403|Forbidden/i.test(txt)) {
    return isYouTube
      ? "Access denied while downloading video (HTTP 403) — try updating your cookies.txt."
      : "The source denied access to the video (HTTP 403).";
  }
  if (/HTTP Error 429|Too Many Requests/i.test(txt)) {
    return "Rate limit exceeded on source platform (HTTP 429); try again shortly.";
  }
  if (/Unsupported URL|No video formats found|Unable to extract/i.test(txt)) {
    return "Unsupported URL or no video found at this link.";
  }
  if (DOWNLOAD_SIZE_RE.test(txt)) {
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
      throw new Error("Selection must be manual or ai.");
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
  if (raw.force_whisper !== undefined && raw.force_whisper !== null) {
    if (typeof raw.force_whisper !== "boolean") throw new Error("force_whisper must be a boolean");
    out.force_whisper = raw.force_whisper;
  }
  if (out.force_whisper && out.skip_transcription) throw new Error("Cannot force Whisper and skip transcription at the same time");

  if (raw.auto_render_on_ai !== undefined && raw.auto_render_on_ai !== null) {
    out.auto_render_on_ai = Boolean(raw.auto_render_on_ai);
  }
  if (out.save_as_draft) {
    out.auto_render_on_ai = false;
  }

  if (raw.focus !== undefined && raw.focus !== null) {
    const focus = String(raw.focus);
    if (!["viral", "humor", "podcast", "dicas", "polemicas", "custom"].includes(focus)) {
      throw new Error("Choose a supported clip focus.");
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
      throw new Error("Minimum clip length must be between 5 and 600 seconds.");
    }
    out.min_len = ml;
  }

  if (raw.max_len !== undefined && raw.max_len !== null) {
    const mx = Number(raw.max_len);
    if (!Number.isFinite(mx) || mx < 5 || mx > 600) {
      throw new Error("Maximum clip length must be between 5 and 600 seconds.");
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
      throw new Error("Maximum clip count must be a whole number between 1 and 20.");
    }
    out.max_clips = mc;
  }

  const renderOpts = sanitizeClipOptions(raw, out);
  Object.assign(out, renderOpts);
  return out;
}

type DownloadProgress = (pct: number, etaSec?: number, message?: string) => void;

interface YtDlpDownloadResult {
  stdout: string;
  stderr: string;
  failure?: string;
}

function runYtDlpWithProgress(
  args: string[],
  timeoutMs: number,
  workerSignal?: AbortSignal,
  onProgress?: DownloadProgress
): Promise<YtDlpDownloadResult> {
  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== "win32";
    const child = spawn("yt-dlp", args, {
      env: ytDlpEnv(),
      detached: useProcessGroup,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const carry = { out: "", err: "" };
    let destination: string | undefined;
    let selectedFormats: string[] = [];
    let currentFormat: string | undefined;
    let streamIndex = 0;
    let streamCount = 1;
    let structuredProgress = false;
    let downloadFinished = false;
    let postprocessing = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    let spawnError: string | undefined;

    const signalChild = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      if (useProcessGroup) {
        try {
          process.kill(-child.pid, signal);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal);
        }
      } else {
        child.kill(signal);
      }
    };

    const stopChild = () => {
      if (killTimer) return;
      signalChild("SIGTERM");
      killTimer = setTimeout(() => signalChild("SIGKILL"), 2000).unref();
    };
    if (workerSignal?.aborted || shuttingDown) stopChild();
    workerSignal?.addEventListener("abort", stopChild, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutMs);

    const reportRawProgress = (rawPct: number, etaSec?: number) => {
      if (!onProgress || postprocessing || !Number.isFinite(rawPct)) return;
      const fraction = Math.min(100, Math.max(0, rawPct)) / 100;
      // Reserve the end of the download phase for merging and other postprocessing.
      const overall = streamCount === 1 ? 98 * fraction
        : streamIndex === 0 ? 88 * fraction
        : 88 + 10 * (streamIndex - 1 + fraction) / (streamCount - 1);
      onProgress(Math.min(98, overall), etaSec, streamIndex > 0 ? "downloading another media stream" : undefined);
    };

    const processLine = (line: string) => {
      if (line.startsWith("CUTSO_FORMATS=")) {
        selectedFormats = line.slice("CUTSO_FORMATS=".length).trim().split("+");
        streamCount = selectedFormats.length;
        return;
      }
      const tpl = line.match(/^CUTSO_DL:(.*):(downloading|finished):([^:]+):([^:]+):([^:]+):([^:]+)$/);
      if (tpl) {
        structuredProgress = true;
        const [, formatId, status, percent, fragmentIndex, fragmentCount, eta] = tpl;
        if (formatId !== currentFormat) {
          const index = selectedFormats.indexOf(formatId);
          // Some downloaders handle combined formats in a single transfer.
          if (formatId === selectedFormats.join("+")) {
            streamIndex = 0;
            streamCount = 1;
          } else {
            streamIndex = index >= 0 ? index : currentFormat === undefined ? 0 : streamIndex + 1;
            streamCount = Math.max(streamCount, streamIndex + 1);
          }
          currentFormat = formatId;
        }
        const finished = status === "finished";
        const count = Number(fragmentCount);
        const rawPct = finished ? 100 : count > 0
          // HLS initialization fragments can report 100% before the media begins.
          ? Number(fragmentIndex) / count * 100
          : Number(percent);
        const etaSec = Number(eta);
        downloadFinished = finished && streamIndex === streamCount - 1;
        reportRawProgress(finished ? rawPct : Math.min(99, rawPct), Number.isFinite(etaSec) && etaSec > 0 ? etaSec : undefined);
        return;
      }
      const postprocessor = line.match(/^CUTSO_POSTPROCESS:([^:]+):(?:started|processing|finished)$/)?.[1];
      if ((postprocessor && (downloadFinished || /^(Merger|MoveFiles|Fixup)/.test(postprocessor))) ||
          /^\[Merger\]|Merging formats into/i.test(line)) {
        if (!postprocessing) {
          postprocessing = true;
          onProgress?.(99, undefined, "finalizing download");
        }
        return;
      }
      if (structuredProgress) return;
      const output = line.match(/^\[download\] Destination: (.+)$/)?.[1];
      if (output) {
        if (destination && output !== destination) {
          streamIndex++;
          streamCount = Math.max(streamCount, streamIndex + 1);
          reportRawProgress(0);
        }
        destination = output;
        return;
      }
      const fragMatch = line.match(/\[download\].*?frag\s+(\d+)\/(\d+)/i);
      if (fragMatch) {
        const cur = Number(fragMatch[1]);
        const tot = Number(fragMatch[2]);
        if (tot > 0) reportRawProgress((cur / tot) * 100);
        return;
      }
      const dlMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%(?:.*?ETA\s+(?:(\d+):)?(\d+):(\d+))?/);
      if (dlMatch) {
        const pct = parseFloat(dlMatch[1]);
        let etaSec: number | undefined;
        if (dlMatch[3] && dlMatch[4]) {
          etaSec = Number(dlMatch[2] || 0) * 3600 + Number(dlMatch[3]) * 60 + Number(dlMatch[4]);
        }
        reportRawProgress(pct, etaSec);
        return;
      }
    };

    const feedChunk = (chunk: Buffer, target: "out" | "err") => {
      const str = chunk.toString("utf8");
      if (target === "out") {
        stdout = (stdout + str).slice(-65_536);
      } else {
        stderr = (stderr + str).slice(-65_536);
      }
      const combined = carry[target] + str;
      const lines = combined.split(/[\r\n]+/);
      carry[target] = lines.pop() || "";
      for (const l of lines) {
        if (l) processLine(l);
      }
    };

    child.stdout?.on("data", (c: Buffer) => feedChunk(c, "out"));
    child.stderr?.on("data", (c: Buffer) => feedChunk(c, "err"));

    child.on("error", (err) => {
      spawnError = err.message;
    });

    child.on("close", (code, sig) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      workerSignal?.removeEventListener("abort", stopChild);
      if (workerSignal?.aborted || shuttingDown) {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        reject(abortErr);
        return;
      }
      if (carry.out) processLine(carry.out);
      if (carry.err) processLine(carry.err);
      if (timedOut) {
        resolve({ stdout: "", stderr: "", failure: `yt-dlp timed out after ${Math.round(timeoutMs / 1000)}s` });
        return;
      }
      const failure = spawnError || (code === 0 ? undefined : `yt-dlp exited with status ${code ?? sig ?? "unknown"}`);
      resolve({ stdout, stderr, failure });
    });
  });
}

function ytDlpDownloadReason(stdout: string, stderr: string): string | undefined {
  const lines = (stdout + "\n" + stderr).split(/[\r\n]+/).reverse().map((line) => line.trim());
  return lines.find((line) => /^\[download\]/i.test(line) && DOWNLOAD_SIZE_RE.test(line))
    || lines.find((line) => /^ERROR:/i.test(line))
    || lines.find((line) => /^WARNING:/i.test(line));
}

async function downloadMediaWithYtDlp(
  url: string,
  destPath: string,
  userId?: number,
  onLog?: (text: string, level?: "info" | "warn") => void,
  workerSignal?: AbortSignal,
  onProgress?: DownloadProgress,
  language?: string
): Promise<{ ok: boolean; audioLanguage?: string; anonymous?: boolean; error?: string; errorDetail?: string }> {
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
  const { hostname } = assertValidVideoCandidateUrl(url);
  const isYouTube = isYouTubeHost(hostname);
  const isTwitchOrKick = /(?:^|\.)(?:twitch\.tv|kick\.com)\.?$/i.test(hostname);

  const formatSelector = mediaFormatSelector(isYouTube, language);
  const maxFileSize = process.env.CUTSO_MAX_DOWNLOAD_SIZE || "1500M";
  const configuredTimeout = Number(process.env.CUTSO_DOWNLOAD_TIMEOUT);
  const timeoutSec = Number.isInteger(configuredTimeout) && configuredTimeout > 0 && configuredTimeout <= 2_147_483
    ? configuredTimeout
    : isTwitchOrKick ? 3600 : 600;
  const pot = isYouTube ? await checkPotProvider() : undefined;
  const potUrl = pot?.available ? pot.url : undefined;
  const cookies = getMediaCookies(hostname, userId);
  const hasCookies = Boolean(cookies);

  const strategies: Array<{
    useCookies: boolean;
    extractorArgs?: string;
    potUrl?: string;
    ipv4?: boolean;
    impersonate?: string;
    label: string;
  }> = potUrl
    ? [{ useCookies: false, potUrl, label: "pot-token" }]
    : [{ useCookies: !isYouTube && hasCookies, label: "default" }];

  if (isYouTube && !potUrl && hasCookies) {
    strategies.push({ useCookies: true, label: "cookies-fallback" });
  }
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
  } else {
    strategies.push({ useCookies: hasCookies, impersonate: "chrome", label: "impersonate-chrome" });
  }

  let lastReason = "unknown error";
  for (let i = 0; i < strategies.length; i++) {
    if (workerSignal?.aborted || shuttingDown) {
      cleanupPartialVideoFiles(path.dirname(destPath));
      throw new ShutdownInterruptedError();
    }
    const strat = strategies[i];
    const usingCookies = strat.useCookies && hasCookies;
    onLog?.(
      `yt-dlp: starting download (${strat.label}, <=1080p, max ${maxFileSize}, timeout=${timeoutSec}s, pot=${strat.potUrl ? "yes" : "no"}, cookies=${usingCookies ? "yes" : "no"}${strat.ipv4 ? ", ipv4" : ""})`
    );
    try {
      fs.rmSync(destPath, { force: true });
      cleanupPartialVideoFiles(path.dirname(destPath));
      const result = await withYtDlpArgs(usingCookies ? cookies : undefined, {
        extractorArgs: strat.extractorArgs, potUrl: strat.potUrl, ipv4: strat.ipv4,
        impersonate: strat.impersonate, verbose: Boolean(strat.potUrl),
      }, (baseArgs) => runYtDlpWithProgress(
        [
          "-f",
          formatSelector,
          "--no-simulate",
          "--print",
          "before_dl:CUTSO_FORMATS=%(format_id)s",
          ...(isYouTube ? ["--print", "after_move:CUTSO_AUDIO=%(requested_formats.-1.language,language|und)s"] : []),
          "--merge-output-format",
          "mp4",
          "--max-filesize",
          maxFileSize,
          "--newline",
          "--progress",
          "--progress-template",
          "download:CUTSO_DL:%(info.format_id)s:%(progress.status)s:%(progress._percent|0)s:%(progress.fragment_index|0)s:%(progress.fragment_count|0)s:%(progress.eta|0)s",
          "--progress-template",
          "postprocess:CUTSO_POSTPROCESS:%(progress.postprocessor)s:%(progress.status)s",
          ...baseArgs,
          "-o",
          destPath,
          "--",
          ytDlpVideoUrl(url),
        ],
        timeoutSec * 1000,
        workerSignal,
        onProgress
      ));
      if (!result.failure && fs.existsSync(destPath) && fs.statSync(destPath).size > 1024) {
        const sizeMb = (fs.statSync(destPath).size / 1_048_576).toFixed(1);
        onLog?.(`yt-dlp: downloaded ${sizeMb} MB (${strat.label})`);
        const audioLanguage = result.stdout.match(/^CUTSO_AUDIO=([a-z]{2,3}(?:-[a-z0-9]{2,8})*)$/im)?.[1];
        return { ok: true, anonymous: !usingCookies, audioLanguage };
      }
      if (strat.potUrl) {
        const potDebug = result.stderr
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => /\[pot[:\]]|PO Token Providers:|bgutil/i.test(l))
          .slice(0, 4)
          .join(" | ");
        if (potDebug) onLog?.(`yt-dlp (${strat.label}) [pot]: ${potDebug}`, "info");
      }
      lastReason = ytDlpDownloadReason(result.stdout, result.stderr)
        || result.failure
        || "Finished without producing an output file";
    } catch (err) {
      if (workerSignal?.aborted || shuttingDown || (err instanceof Error && err.name === "AbortError")) {
        fs.rmSync(destPath, { force: true });
        cleanupPartialVideoFiles(path.dirname(destPath));
        throw new ShutdownInterruptedError();
      }
      lastReason = err instanceof Error ? err.message : String(err);
    }

    log.warn("download", `yt-dlp (${strat.label}) failed for ${url}`, lastReason.slice(0, 800));
    onLog?.(`yt-dlp (${strat.label}) failed: ${lastReason.slice(0, 800)}`, "warn");
    const nextStrategy = strategies[i + 1];
    const shouldRetry =
      /Requested format is not available|HTTP (?:Error )?403|Forbidden|Cloudflare|impersonat|Sign in to confirm|not a bot|player response|age[- ]restricted|confirm your age|members[- ]only|login required|authentication required|private video/i.test(lastReason);
    if (!nextStrategy || !shouldRetry) break;
    onLog?.(`yt-dlp: retrying with ${nextStrategy.label}...`);
  }

  cleanupPartialVideoFiles(path.dirname(destPath));
  return {
    ok: false,
    error: translateDownloadError(lastReason, isYouTube),
    errorDetail: lastReason.slice(0, 800),
  };
}

function videosFromSource(url: string): Video[] {
  const youtubeId = extractYouTubeId(url);
  return youtubeId ? db.videos.where("youtube_id", youtubeId) : db.videos.where("source_url", url);
}

export function videoLanguageInfo(video: Video, includeDetails = false) {
  const transcript = sql().prepare("SELECT language, source FROM transcripts WHERE video_id = ?").get(video.id);
  return {
    audio_language: video.audio_language ?? null,
    caption_language: transcript?.language ?? null,
    caption_source: !includeDetails && transcript?.source === "whisper" ? "automatic" : transcript?.source ?? null,
  };
}

export function findDownloadedVideo(url: string, userId: number, language?: string, forceWhisper = false): Video | undefined {
  return videosFromSource(url)
    .filter((video) => video.user_id === userId &&
      Boolean(video.options.force_whisper) === forceWhisper &&
      reusableTranscriptTiming(video, forceWhisper) &&
      (video.options.caption_language || "") === (language?.toLowerCase() || "") &&
      (!video.youtube_id || video.audio_selection === (language?.toLowerCase() || "original")) && video.has_real_media && video.path &&
      fs.statSync(video.path, { throwIfNoEntry: false })?.isFile())
    .sort((a, b) => b.created_at - a.created_at)[0];
}

function reusableTranscriptTiming(video: Video, forceWhisper: boolean): boolean {
  const transcript = db.transcripts.get(video.id);
  if (forceWhisper && transcript?.source !== "whisper") return false;
  // Older YouTube transcripts distribute words over the entire display cue.
  return !(video.youtube_id && transcript?.source === "youtube" && !transcript.caption_format);
}

function reusableSourceVideos(video: Video, meta: MediaProbe): Video[] {
  if (!video.source_url || meta.is_live || !meta.duration_detected) return [];
  // Analysis trim options are independent of the coverage of the source file.
  return videosFromSource(video.source_url).filter((cached) => {
    const anonymous = cached.shareable_source ?? cached.logs?.some((entry) =>
      entry.step === "download" && entry.text.startsWith("Direct media file downloaded ("));
    const target = video.options.caption_language;
    const compatibleAudio = cached.audio_selection === (target || "original") ||
      (cached.audio_selection && matchesCaptionLanguage(cached.audio_language, target));
    return (!video.youtube_id || compatibleAudio) &&
      cached.id !== video.id && cached.has_real_media && cached.path && anonymous &&
      cached.duration && Math.abs(cached.duration - meta.duration) <= 1;
  });
}

async function copyCachedSource(candidates: Video[], duration: number, dest: string): Promise<Video | undefined> {
  for (const cached of candidates) {
    if (!cached.path) continue;
    try {
      await fs.promises.copyFile(cached.path, dest, fs.constants.COPYFILE_FICLONE);
      if (await isValidLocalMedia(dest, duration)) return cached;
      await fs.promises.rm(dest, { force: true });
    } catch (error) {
      log.warn("download", "Could not copy cached source", error);
    }
  }
}

function cachedSourceTranscript(video: Video, candidates: Video[], duration: number): Transcript | undefined {
  if (db.videos.get(video.id)?.options.skip_transcription) return;
  const target = video.options.caption_language;
  for (const source of candidates) {
    if (video.youtube_id && source.audio_selection !== (target || "original")) continue;
    const transcript = db.transcripts.get(source.id);
    if (!transcript?.shareable || !transcript.segments.length) continue;
    if (!reusableTranscriptTiming(source, video.options.force_whisper === true)) continue;
    if (target ? !matchesCaptionLanguage(transcript.language, target) : source.options.caption_language) continue;
    if (transcript.segments.some((segment) => segment.start < 0 || segment.end > duration + 1)) continue;
    return transcript;
  }
}

export function addVideoUrl(
  url: string,
  userId: number,
  options: AnalysisOptions = {},
  preloadedMeta?: Partial<MediaProbe>
): { video_id: string; job_id: string } {
  assertAcceptingNewJobs();
  const parsed = assertValidVideoCandidateUrl(url);
  ensureDirs();
  const validatedOptions = validateAndSanitizeAnalysisOptions(options as Record<string, unknown>);
  const vid = newId();
  const jid = newId();
  const ts = now();
  const title = preloadedMeta?.title || parsed.hostname + parsed.pathname;

  const video: Video = {
    id: vid,
    user_id: userId,
    source_url: url,
    youtube_id: extractYouTubeId(url) ?? undefined,
    title,
    author: preloadedMeta?.author || "Imported from URL",
    duration: preloadedMeta?.duration || 180,
    resolution: preloadedMeta?.resolution || null,
    thumbnail_url: preloadedMeta?.thumbnail_url || null,
    thumbnail_path: null,
    path: null,
    has_real_media: false,
    options: { caption_position: "auto", ...validatedOptions },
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
    progress: 8,
    message: "queued for download",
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
  const media = await probeLocalMedia(dest).catch((error: unknown) => {
    fs.rmSync(vDir, { recursive: true, force: true });
    throw error;
  });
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
    audio_language: media.audioLanguage,
    thumbnail_url: null,
    thumbnail_path: hasThumb ? thumbPath : null,
    path: dest,
    has_real_media: true,
    options: { caption_position: "auto", ...validatedOptions },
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
    message: "queued for transcription",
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

  if (video.options?.auto_render_on_ai) {
    if ((res.engine === "ai" || res.engine === "gemini") && res.clips.length > 0) {
      const renderOpts: Record<string, unknown> = {
        smart_framing: video.options.smart_framing,
        ...(video.options.smart_framing !== "auto" ? { mode: video.options.mode ?? "fill" } : {}),
        captions: video.options.captions,
        caption_style: video.options.caption_style,
        caption_size: video.options.caption_size,
        uppercase: video.options.uppercase,
        show_title: video.options.show_title,
        title_position: video.options.title_position,
        title_duration: video.options.title_duration,
        title_background: video.options.title_background,
        show_credits: video.options.show_credits,
        credits_text: video.options.credits_text,
      };
      let queuedCount = 0;
      for (const clip of res.clips) {
        try {
          startRender(clip.id, video.user_id, renderOpts);
          queuedCount++;
        } catch (err) {
          appendLog(
            video,
            job,
            "done",
            `Auto-render skipped for "${clip.title}": ${err instanceof Error ? err.message : String(err)}`,
            "warn"
          );
        }
      }
      if (queuedCount > 0) {
        appendLog(
          video,
          job,
          "done",
          `Auto-queued ${queuedCount} render(s) (AI clip selection succeeded)`,
          "info"
        );
      }
    } else if (res.clips.length > 0) {
      appendLog(
        video,
        job,
        "done",
        `Auto-render skipped: clip selection used ${res.engine} mode instead of AI`,
        "info"
      );
    }
  }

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
    if (workerSignal?.aborted) throw new ShutdownInterruptedError();
    if (mediaReady && video.path) {
      video.resume_stage = video.resume_stage === "selecting" ? "selecting" : "transcribing";
      appendLog(video, job, "download", "Checkpoint hit: verified local media already exists on disk — skipping download", "info");
    } else {
      let dlQueueLogged = false;
      const releaseDownload = await acquireDownloadSlot(videoId, workerSignal, (pos, total) => {
        if (workerSignal?.aborted || shuttingDown) return;
        video.status = "queued";
        video.resume_stage = "downloading";
        db.videos.update(video);
        job.status = "queued";
        setJob(
          job,
          8,
          pos > 0 ? `queued for download (position ${pos} of ${total})` : "queued for download"
        );
        if (!dlQueueLogged) {
          dlQueueLogged = true;
          appendLog(
            video,
            job,
            "download",
            `Waiting in download queue (position ${pos} of ${total})`,
            "info"
          );
        }
      });
      try {
        if (workerSignal?.aborted || shuttingDown) throw new ShutdownInterruptedError();
        job.status = "running";
        cleanupPartialVideoFiles(vDir);
        video.has_real_media = false;
        video.audio_language = undefined;
        video.audio_selection = undefined;
        video.shareable_source = false;
        video.path = null;
        video.resume_stage = "downloading";
        video.status = "downloading";
        transaction(() => {
          db.videos.update(video);
          setJob(job, 15, "preparing download");
        });
        const cachedProbe = verifiedProbeCache.get(`${video.user_id}:${url}`);
        const meta = cachedProbe && cachedProbe.expiresAt > Date.now()
          ? cachedProbe.probe
          : await probeUrlMetadata(url, video.user_id);
        if (workerSignal?.aborted) throw new ShutdownInterruptedError();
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

        setJob(job, 18, "checking video cache");
        const dlStart = now();
        let lastDlEmitMs = 0;
        let lastDownloadMessage: string | undefined;
        const handleDownloadProgress: DownloadProgress = (pct, etaSec, message) => {
          if (workerSignal?.aborted || shuttingDown) return;
          const clampedPct = Math.min(99, Math.max(0, pct));
          const mapped = Math.min(47, Math.round(18 + (clampedPct / 100) * 30));
          jobDownloadTelemetry.set(job.id, {
            startedAt: dlStart,
            frac: Math.max(0.01, clampedPct / 100),
            etaSec,
          });
          const msNow = Date.now();
          if (message !== lastDownloadMessage || mapped > job.progress || msNow - lastDlEmitMs >= 900) {
            lastDownloadMessage = message;
            lastDlEmitMs = msNow;
            setJob(job, Math.max(job.progress, mapped), message ?? `downloading video (${Math.round(clampedPct)}%)`);
          }
        };

        let downloaded = false;
        let anonymous = false;
        const reusableSources = reusableSourceVideos(video, meta);
        let cachedSource: Video | undefined;
        let downloadError: string | undefined;
        let downloadDetail: string | undefined;
        try {
          cachedSource = await copyCachedSource(reusableSources, meta.duration, directPath);
          downloaded = Boolean(cachedSource);
          if (workerSignal?.aborted) throw new ShutdownInterruptedError();
          anonymous = downloaded;
          if (cachedSource) {
            video.audio_language = cachedSource.audio_language;
            appendLog(video, job, "download", "Reused cached source media", "info");
          } else {
            appendLog(video, job, "download", "No reusable video in cache; downloading from source", "info");
            setJob(job, 18, "downloading video");
            jobDownloadTelemetry.set(job.id, { startedAt: dlStart, frac: 0 });
            downloaded = await tryDownloadDirectMedia(url, directPath, workerSignal, handleDownloadProgress);
            if (downloaded) {
              anonymous = true;
              const sizeMb = (fs.statSync(directPath).size / 1_048_576).toFixed(1);
              appendLog(video, job, "download", `Direct media file downloaded (${sizeMb} MB)`, "info");
            }
          }
          if (!downloaded) {
            const dl = await downloadMediaWithYtDlp(
              url,
              directPath,
              video.user_id,
              (msg, level) => {
                appendLog(video, job, "download", msg, level || "info");
              },
              workerSignal,
              handleDownloadProgress,
              video.options.caption_language
            );
            video.audio_language = dl.audioLanguage;
            downloaded = dl.ok;
            anonymous = dl.anonymous === true;
            downloadError = dl.error;
            downloadDetail = dl.errorDetail;
          }
        } finally {
          jobDownloadTelemetry.delete(job.id);
        }
        if (!downloaded) {
          throw new DownloadMediaError(
            downloadError || "could not download video: unknown error",
            downloadDetail || downloadError || "unknown download error"
          );
        }

        setJob(job, 48, "verifying video file");
        const localInfo = await probeLocalMedia(directPath);
        if (workerSignal?.aborted) throw new ShutdownInterruptedError();
        video.path = directPath;
        video.has_real_media = true;
        if (!video.audio_language || video.audio_language === "und") video.audio_language = localInfo.audioLanguage;
        if (video.youtube_id) {
          video.audio_selection = video.options.caption_language || "original";
          appendLog(video, job, "download", `Audio language: ${video.audio_language || "unknown"} (requested: ${video.audio_selection})`, "info");
        }
        video.shareable_source = anonymous && !meta.is_live;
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
        const thumbnailExtracted = await extractThumbnail(directPath, thumbPath, localInfo.duration) ||
          (!cachedSource && await downloadThumbnail(video.thumbnail_url, thumbPath, url));
        if (workerSignal?.aborted) throw new ShutdownInterruptedError();
        if (thumbnailExtracted) {
          video.thumbnail_path = thumbPath;
        }
        const transcriptSources = video.youtube_id && Math.abs(localInfo.duration - meta.duration) <= 1
          ? reusableSources
          : cachedSource ? [cachedSource] : [];
        const transcript = cachedSourceTranscript(video, transcriptSources, localInfo.duration);
        transaction(() => {
          if (transcript) {
            db.transcripts.set(videoId, transcript);
            video.resume_stage = "selecting";
            appendLog(video, job, "transcribe", "Reused cached transcript", "info");
          }
          db.videos.update(video);
        });
        mediaReady = true;
      } finally {
        releaseDownload();
      }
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
      if (workerSignal?.aborted) throw new ShutdownInterruptedError();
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
    if (workerSignal?.reason === "user-cancelled") return;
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
      if (workerSignal?.aborted) throw new ShutdownInterruptedError();
      transaction(() => {
        db.transcripts.set(videoId, transcript);
        video.warning = warning;
        video.resume_stage = "selecting";
        db.videos.update(video);
      });
    }

    await finishAnalysis(video, job, workerSignal);
  } catch (err) {
    if (workerSignal?.reason === "user-cancelled") return;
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
    throw new Error("Choose a supported transcription language.");
  }
  return v.split("-")[0];
}

/** Re-runs transcription for an already downloaded video. */
export function startTranscription(
  videoId: string,
  userId: number,
  opts: { language?: string; force_whisper?: boolean } = {}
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
  if (activeWorkers.has(`video:${videoId}`)) {
    throw new Error("previous video task is still stopping");
  }
  const language = normalizeLanguage(opts.language);
  if (opts.force_whisper !== undefined) {
    video.options = { ...video.options, force_whisper: opts.force_whisper, skip_transcription: false };
  }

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
    const forceWhisper = video.options.force_whisper === true;
    if (forceWhisper) appendLog(video, job, "transcribe", "Using local Whisper as requested", "info");
    const sourceUrl = video.source_url;
    const online = !forceWhisper && !preferredLanguage && sourceUrl && extractYouTubeId(sourceUrl)
      ? await importYouTubeCaptions(
          { url: sourceUrl, dir: path.dirname(video.path), userId: video.user_id },
          video.duration || 60, job, video, workerSignal
        )
      : null;
    const captions = online ?? (!forceWhisper && !preferredLanguage && video.options.caption_language
      ? await embeddedCaptions(video.path, video.options.caption_language, video.duration || 60, workerSignal) : null);
    const skipped = () => db.videos.get(video.id)?.options.skip_transcription;
    // Keep explicit language requests on Whisper and avoid replacing an existing
    // transcript if recovering captions and transcription both fail.
    const w = captions || skipped()
      ? null
      : await runWhisper(video.path, video.duration || 60, job, preferredLanguage ?? (video.audio_language === "und" ? undefined : video.audio_language?.split("-")[0]), video, [45, 96], workerSignal);
    if (workerSignal?.aborted) throw new ShutdownInterruptedError();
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
    const source = captions ?? (w?.transcript && { ...w.transcript, shareable: true });
    if (!source) throw new Error(w?.error || "transcription failed");
    const { transcript, warning } = await localizeCaptions(video, source);
    if (workerSignal?.aborted) throw new ShutdownInterruptedError();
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
    if (workerSignal?.reason === "user-cancelled") return;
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
    if (workerSignal?.reason === "user-cancelled") return;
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
      throw new Error("Framing mode must be fill or blur.");
    }
    out.mode = mode as "fill" | "blur";
  }
  if (raw.caption_style !== undefined && raw.caption_style !== null) {
    const cs = String(raw.caption_style);
    if (!["yellow", "white", "violet"].includes(cs)) {
      throw new Error("Choose a supported caption style.");
    }
    out.caption_style = cs as "yellow" | "white" | "violet";
  }
  if (raw.caption_position != null) {
    const position = raw.caption_position;
    if (position !== "auto" && position !== "bottom" && position !== "center") throw new Error("invalid caption_position");
    out.caption_position = position;
  }
  if (raw.caption_size !== undefined && raw.caption_size !== null) {
    const csz = String(raw.caption_size);
    if (!["sm", "md", "lg", "xl"].includes(csz)) {
      throw new Error("Choose a supported caption size.");
    }
    out.caption_size = csz as "sm" | "md" | "lg" | "xl";
  }
  if (raw.title_position !== undefined && raw.title_position !== null) {
    const tp = String(raw.title_position);
    if (!["top", "center", "bottom"].includes(tp)) {
      throw new Error("Choose a supported title position.");
    }
    out.title_position = tp as "top" | "center" | "bottom";
  }
  if (raw.title_duration !== undefined && raw.title_duration !== null) {
    const td = String(raw.title_duration);
    if (!["always", "start"].includes(td)) {
      throw new Error("Choose a supported title duration.");
    }
    out.title_duration = td as "always" | "start";
  }
  if (raw.title_background !== undefined && raw.title_background !== null) {
    const tb = String(raw.title_background);
    if (!["none", "dark", "accent"].includes(tb)) {
      throw new Error("Choose a supported title background.");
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
    "caption_position",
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
      message: "queued for render",
      error: null,
      created_at: ts,
      updated_at: ts,
    });
  });

  enqueueRenderTask(rid, jid);
  return { render_id: rid, job_id: jid };
}

export function getAdminQueue(search: string, stage: string, status: string, requestedPage: number) {
  const videos = ["queued", "downloading", "transcribing"].flatMap((state) => db.videos.where("status", state));
  const renders = ["queued", "processing"].flatMap((state) => db.renders.where("status", state));
  const items = [
    ...videos.map((video) => {
      const waiting = video.status === "queued" || !activeWorkers.has(`video:${video.id}`);
      const queue = getVideoQueueInfo(video);
      return {
        id: video.id, kind: "video", title: video.title, userId: video.user_id,
        stage: queue.queue_stage ?? (video.resume_stage === "transcribing" ||
          video.status === "transcribing" || video.has_real_media ? "transcribe" : "download"),
        status: waiting ? "queued" : "processing", createdAt: video.created_at,
        progress: () => getVideoProgressInfo(video),
      };
    }),
    ...renders.map((render) => {
      const clip = db.clips.get(render.clip_id);
      const video = clip && db.videos.get(clip.video_id);
      return {
        id: render.id, kind: "render", title: clip?.title ?? video?.title,
        userId: video?.user_id, stage: "render",
        status: render.status, createdAt: render.created_at,
        progress: () => getRenderProgressInfo(render),
      };
    }),
  ].filter((item) => (!stage || item.stage === stage) && (!status || item.status === status))
    .map((item) => ({ ...item, email: item.userId == null ? null : db.users.get(item.userId)?.email ?? null }))
    .filter((item) => !search || [item.title, item.email].some((value) => value?.toLowerCase().includes(search)))
    .sort((a, b) => Number(b.status === "processing") - Number(a.status === "processing") ||
      a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const pageSize = 50;
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const page = Math.min(requestedPage, totalPages);
  return {
    items: items.slice((page - 1) * pageSize, page * pageSize).map((item) => {
      const { job_id, progress, queue_position, queue_total, estimated_remaining_seconds } = item.progress();
      return {
        id: item.id, kind: item.kind, title: item.title ?? null, email: item.email,
        stage: item.stage, status: item.status, job_id, progress, queue_position, queue_total,
        estimated_remaining_seconds,
      };
    }),
    page, total_pages: totalPages, total: items.length,
  };
}

export function cancelQueueItem(
  kind: "video" | "render", id: string, allowActiveVideo = false, expectedJobId?: string | null
): boolean {
  return transaction(() => {
    let job: Job | undefined;
    let discardDownload = false;
    if (kind === "video") {
      const video = db.videos.get(id);
      if (!video || !(video.status === "queued" ||
        (allowActiveVideo && ["downloading", "transcribing"].includes(video.status)))) return false;
      job = (video.active_job_id && db.jobs.get(video.active_job_id)) || findLatestVideoJob(id);
      if (job?.status === "cancelled" || (expectedJobId !== undefined && expectedJobId !== (job?.id ?? null))) return false;
      discardDownload = video.status === "downloading" && !video.has_real_media;
      video.status = video.previous_status || "draft";
      clearVideoCheckpoint(video);
      db.videos.update(video);
    } else {
      const render = db.renders.get(id);
      if (!render || !["queued", "processing"].includes(render.status)) return false;
      job = (render.job_id && db.jobs.get(render.job_id)) || findRenderJob(id);
      if (job?.status === "cancelled" || (expectedJobId !== undefined && expectedJobId !== (job?.id ?? null))) return false;
      db.renders.delete(id);
    }
    if (job) {
      job.status = "cancelled";
      job.message = "cancelled";
      job.updated_at = now();
      db.jobs.update(job);
    }
    onCommit(() => {
      const worker = activeWorkers.get(`${kind}:${id}`);
      cancelQueuedOrActiveEntity(kind, id, "user-cancelled");
      const cleanup = () => {
        if (kind === "render") {
          cleanupPartialRenderFiles(id);
        } else {
          const directory = path.resolve(VIDEOS_DIR, id);
          cleanupPartialVideoFiles(directory);
          if (discardDownload && directory.startsWith(path.resolve(VIDEOS_DIR) + path.sep)) {
            try {
              fs.rmSync(path.join(directory, "source.mp4"), { force: true });
            } catch (error) {
              log.error("worker", `could not clean cancelled download ${id}`, error);
            }
          }
        }
      };
      if (worker) void worker.promise.then(cleanup);
      else cleanup();
      emitStateChange(`${kind}:${id}`, ...(job ? [`job:${job.id}`] : []));
    });
    return true;
  });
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

  setJob(job, 15, "analyzing framing");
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

  let reframed: Awaited<ReturnType<typeof reframeExternally>> | undefined;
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
        const engine = db.siteSettings.smart_framing_engine ?? "pyautoflip";
        if (engine === "builtin") {
          layout = await getOrAnalyzeLayout(clip, video.path, faceMinHeight, minSegment, job, workerSignal);
        } else {
          reframed = await reframeExternally(engine, video.path, clip.start, clip.end - clip.start, workerSignal, (progress, message) => {
            if (!workerSignal?.aborted && (progress > job.progress || message !== job.message)) {
              setJob(job, progress, message);
            }
          });
        }
      } catch (error) {
        if (workerSignal?.aborted) throw error;
        const detail = error as Error & { stderr?: string; code?: string };
        const reason = detail.code === "ENOENT" ? detail.message.split("\n")[0] : lastLine(detail.stderr || "") || detail.message.split("\n")[0];
        warnings.push(`smart_framing unavailable: ${reason}`);
      }
      if (job.message !== "rendering") setJob(job, reframed ? 75 : job.progress, "rendering");
    }
    r.warnings = warnings;
    const renderStartProgress = job.progress;
    const info = await renderClip({
      videoPath: video.path,
      reframedVideoPath: reframed?.file,
      transcript,
      start: clip.start,
      end: clip.end,
      outPath: out,
      layout,
      mode: opts.mode ?? clip.options?.mode ?? video.options.mode ?? "fill",
      cropX: Number(opts.crop_x ?? clip.options?.crop_x ?? 0.5),
      captions: opts.captions ?? clip.options?.captions ?? video.options.captions ?? true,
      captionStyle: opts.caption_style ?? clip.options?.caption_style ?? video.options.caption_style ?? "yellow",
      captionPosition: opts.caption_position ?? clip.options?.caption_position ?? video.options.caption_position ?? "bottom",
      splitRanges: reframed?.splitRanges,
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
        const mapped = renderStartProgress + Math.round(pct * (95 - renderStartProgress) / 100);
        if (!workerSignal?.aborted && mapped > job.progress) {
          setJob(job, mapped, "rendering");
        }
      },
    });

    workerSignal?.throwIfAborted();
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
    if (workerSignal?.reason === "user-cancelled") return;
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
  } finally {
    await reframed?.cleanup().catch((error) => log.error("render", "Could not remove temporary reframing files", error));
  }
}

export function startScheduler(): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    void publishScheduledPosts().catch((error) => log.error("scheduler", "Could not process scheduled posts", error));
  }, 5000);
  publishStatusTimer = setInterval(() => {
    void refreshPublishingPosts().catch((error) => log.error("scheduler", "Could not check publishing posts", error));
  }, 30000);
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
        savePublishResult(post, res);
      } catch (err) {
        log.error("scheduler", `post ${post.id} failed`, err);
        post.status = "failed";
        post.error = err instanceof Error ? err.message.slice(0, 500) : "publish failed";
      }
      db.posts.update(post);
    }
  }
}

function savePublishResult(post: Post, result: PublishResult): void {
  post.status = result.pending ? "publishing" : result.failed ? "failed" : "published";
  post.result = JSON.stringify(result);
  post.error = result.error?.slice(0, 500) ?? null;
}

async function refreshPublishingPosts(): Promise<void> {
  if (checkingPublishStatus || shuttingDown) return;
  checkingPublishStatus = true;
  try {
    const unconfirmed = db.posts.where("status", "failed").filter((post) =>
      post.provider === "schedule-n-chill" && post.result && post.error?.endsWith(": Delivery failed"));
    for (const post of [...db.posts.where("status", "publishing"), ...unconfirmed]) {
      if (shuttingDown) break;
      const provider = getProvider(post.provider);
      if (!provider?.checkPublishStatus || !post.result || !post.channels?.length) continue;
      try {
        const pending = JSON.parse(post.result) as PublishResult;
        if (!pending.id || (post.status === "publishing" && !pending.pending)) continue;
        const account = db.accounts.get(post.account_id);
        const result = account
          ? await provider.checkPublishStatus(pending.id, JSON.parse(account.credentials), post.channels)
          : { id: pending.id, url: "", failed: true, error: "account or provider was removed" };
        if (!result.pending || post.status === "failed") {
          savePublishResult(post, result);
          db.posts.update(post);
        }
      } catch (error) {
        log.error("scheduler", `Could not check the delivery of post ${post.id}`, error);
      }
    }
  } finally {
    checkingPublishStatus = false;
  }
}

export function stopScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
  if (publishStatusTimer) {
    clearInterval(publishStatusTimer);
    publishStatusTimer = null;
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
  syncConcurrencyFromSettings();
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
