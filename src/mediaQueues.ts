import { log } from "./log.js";
import {
  ShutdownInterruptedError,
  emitStateChange,
  envMaintenanceLocked,
  getManualMaintenanceMode,
  isMaintenanceMode,
  isShuttingDown,
  resetRuntimeStateForTest,
} from "./runtimeState.js";
import { db } from "./store.js";
import {
  getDefaultTranscribeConcurrency,
  getTranscribeConcurrency as getTranscribePoolConcurrency,
  getTranscribeQueuePosition,
  getTranscribeQueueStats,
  setTranscribeConcurrency as setTranscribePoolConcurrency,
} from "./transcribe.js";

export interface ActiveWorker {
  key: string;
  kind: "video" | "render";
  entityId: string;
  jobId: string;
  controller: AbortController;
  promise: Promise<void>;
}

export interface QueuedTask {
  key: string;
  kind: "video" | "render";
  entityId: string;
  jobId: string;
  run: (signal: AbortSignal) => Promise<void>;
}

interface DownloadWaiter {
  videoId: string;
  signal?: AbortSignal;
  resolve: () => void;
  reject: (err: unknown) => void;
  onQueueChange?: (position: number, totalWaiting: number) => void;
  cleanupAbort?: () => void;
}

export const activeWorkers = new Map<string, ActiveWorker>();
const queuedVideoTasks: QueuedTask[] = [];
const queuedRenderTasks: QueuedTask[] = [];
let activeDownloadCount = 0;
const downloadWaiters: DownloadWaiter[] = [];

function clampConcurrency(raw: unknown, fallback = 1): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.max(1, Math.min(16, Math.round(n)));
}

const ENV_DOWNLOAD_CONCURRENCY = clampConcurrency(
  process.env.CUTSO_DOWNLOAD_CONCURRENCY || process.env.CUTSO_VIDEO_CONCURRENCY,
  1
);
const ENV_RENDER_CONCURRENCY = clampConcurrency(process.env.CUTSO_RENDER_CONCURRENCY, 1);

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

export function pumpDownloadQueue(): void {
  if (isShuttingDown()) return;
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

export function acquireDownloadSlot(
  videoId: string,
  signal?: AbortSignal,
  onQueueChange?: (position: number, totalWaiting: number) => void
): Promise<() => void> {
  if (signal?.aborted || isShuttingDown()) {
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

function runningCount(kind: "video" | "render"): number {
  let n = 0;
  for (const w of activeWorkers.values()) {
    if (w.kind === kind) n++;
  }
  return n;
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

export function pumpQueues(): void {
  if (isShuttingDown()) return;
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

export function enqueueVideoTask(
  videoId: string,
  jobId: string,
  run: (signal: AbortSignal) => Promise<void>
): void {
  const key = `video:${videoId}`;
  if (activeWorkers.has(key) || queuedVideoTasks.some((t) => t.key === key)) return;
  queuedVideoTasks.push({ key, kind: "video", entityId: videoId, jobId, run });
  setTimeout(() => pumpQueues(), 25);
}

export function enqueueRenderTask(
  renderId: string,
  jobId: string,
  run: (signal: AbortSignal) => Promise<void>
): void {
  const key = `render:${renderId}`;
  if (activeWorkers.has(key) || queuedRenderTasks.some((t) => t.key === key)) return;
  queuedRenderTasks.push({
    key,
    kind: "render",
    entityId: renderId,
    jobId,
    run,
  });
  setTimeout(() => pumpQueues(), 25);
}

export function cancelQueuedOrActiveEntity(
  kind: "video" | "render",
  entityId: string,
  reason?: string
): void {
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
    manual_maintenance: getManualMaintenanceMode(),
    env_locked: envMaintenanceLocked(),
    shutting_down: isShuttingDown(),
    active_videos: activeVideos,
    active_renders: activeRenders,
    queued_videos: queuedVideos,
    queued_renders: queuedRenders,
    active_workers: activeWorkers.size,
    active_total: activeTotal,
    safe_to_restart: !isShuttingDown() && activeTotal === 0,
    queues: getConcurrencySettings().queues,
  };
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
  resetRuntimeStateForTest();
}
