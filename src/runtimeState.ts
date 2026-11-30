import { EventEmitter } from "node:events";
import { onCommit } from "./database.js";
import type { Job } from "./store.js";

export type DownloadProgress = (pct: number, etaSec?: number, message?: string) => void;

const stateEmitter = new EventEmitter();
stateEmitter.setMaxListeners(250);

let manualMaintenanceMode = false;
let shuttingDown = false;
let shutdownPromise: Promise<void> | null = null;

export const activeTranscriptions = new Map<string, { controller: AbortController; skipped: boolean }>();
export const jobTranscriptionTelemetry = new Map<
  string,
  { startedAt: number; audioFrac: number; duration: number; phase: "extracting" | "transcribing" }
>();
export const jobDownloadTelemetry = new Map<
  string,
  { startedAt: number; frac: number; etaSec?: number }
>();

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

export function combineAbortSignals(a?: AbortSignal, b?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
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

export function envMaintenanceLocked(): boolean {
  const v = String(process.env.CUTSO_MAINTENANCE || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function isShuttingDown(): boolean {
  return shuttingDown;
}

export function setShuttingDown(value: boolean): void {
  shuttingDown = Boolean(value);
}

export function getShutdownPromise(): Promise<void> | null {
  return shutdownPromise;
}

export function setShutdownPromise(promise: Promise<void> | null): void {
  shutdownPromise = promise;
}

export function getManualMaintenanceMode(): boolean {
  return manualMaintenanceMode;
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

export function resetRuntimeStateForTest(): void {
  manualMaintenanceMode = false;
  shuttingDown = false;
  shutdownPromise = null;
}

export function emitKeysForJob(job: Job): string[] {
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
