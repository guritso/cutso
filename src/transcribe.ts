import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  PYTHON_BIN,
  WHISPER_BEAM,
  WHISPER_DIR,
  WHISPER_LANGUAGE,
  WHISPER_MODEL,
  WHISPER_THREADS,
  WHISPER_TIMEOUT,
} from "./config.js";
import { lastLine, log } from "./log.js";
import type { Transcript, TranscriptSegment, TranscriptWord } from "./store.js";
import { LOCAL_MEDIA_INPUT } from "./mediaInput.js";

const execFileAsync = promisify(execFile);

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "transcribe.py"
);

let availableCache: boolean | null = null;
let lastCheckAt = 0;

/** True when python3 and faster-whisper are installed. Only caches positive results. */
export async function hasWhisper(): Promise<boolean> {
  if (availableCache) return true;
  if (Date.now() - lastCheckAt < 30_000 && availableCache === false) return false;
  lastCheckAt = Date.now();
  try {
    if (!fs.existsSync(SCRIPT_PATH)) throw new Error(`script not found: ${SCRIPT_PATH}`);
    await execFileAsync(PYTHON_BIN, ["-c", "import faster_whisper"], { timeout: 20_000 });
    availableCache = true;
  } catch (err) {
    availableCache = false;
    log.warn("whisper", "faster-whisper unavailable", err);
  }
  return availableCache;
}

export function hasWhisperCached(): boolean {
  return availableCache !== false;
}

export function whisperInfo(): { model: string; language: string } {
  return { model: WHISPER_MODEL, language: WHISPER_LANGUAGE };
}

// Semaphore with concurrency configurable at runtime from the admin panel.
const ENV_TRANSCRIBE_CONCURRENCY = Math.max(
  1,
  Math.min(16, Math.round(Number(process.env.CUTSO_TRANSCRIBE_CONCURRENCY || 1) || 1))
);
let transcribeConcurrency = ENV_TRANSCRIBE_CONCURRENCY;
let activeTranscribeCount = 0;

interface TranscribeWaiter {
  id: string;
  signal?: AbortSignal;
  resolve: () => void;
  reject: (err: unknown) => void;
  onQueueChange?: (position: number, totalWaiting: number) => void;
  cleanupAbort?: () => void;
}
const transcribeWaiters: TranscribeWaiter[] = [];

export function getDefaultTranscribeConcurrency(): number {
  return ENV_TRANSCRIBE_CONCURRENCY;
}

export function getTranscribeConcurrency(): number {
  return transcribeConcurrency;
}

export function setTranscribeConcurrency(limit: number): number {
  const next = Math.max(1, Math.min(16, Math.round(Number(limit) || 1)));
  transcribeConcurrency = next;
  pumpTranscribeQueue();
  return transcribeConcurrency;
}

export function getTranscribeQueueStats(): { active: number; waiting: number; limit: number } {
  return {
    active: activeTranscribeCount,
    waiting: transcribeWaiters.length,
    limit: transcribeConcurrency,
  };
}

export function getTranscribeQueuePosition(
  queueId: string
): { position: number; waiting: number; active: number; limit: number } | null {
  const idx = transcribeWaiters.findIndex((w) => w.id === queueId);
  if (idx < 0) return null;
  return {
    position: idx + 1,
    waiting: transcribeWaiters.length,
    active: activeTranscribeCount,
    limit: transcribeConcurrency,
  };
}

function notifyTranscribeWaiters(): void {
  const total = transcribeWaiters.length;
  for (let i = 0; i < total; i++) {
    try {
      transcribeWaiters[i].onQueueChange?.(i + 1, total);
    } catch {
      // ignore listener errors
    }
  }
}

function pumpTranscribeQueue(): void {
  while (activeTranscribeCount < transcribeConcurrency && transcribeWaiters.length > 0) {
    const waiter = transcribeWaiters.shift()!;
    waiter.cleanupAbort?.();
    if (waiter.signal?.aborted) {
      waiter.reject(new TranscriptionSkippedError());
      continue;
    }
    activeTranscribeCount++;
    waiter.resolve();
  }
  notifyTranscribeWaiters();
}

export function acquireTranscribeSlot(
  queueId = "",
  signal?: AbortSignal,
  onQueueChange?: (position: number, totalWaiting: number) => void
): Promise<() => void> {
  if (signal?.aborted) {
    return Promise.reject(new TranscriptionSkippedError());
  }

  const makeReleaser = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeTranscribeCount = Math.max(0, activeTranscribeCount - 1);
      pumpTranscribeQueue();
    };
  };

  if (activeTranscribeCount < transcribeConcurrency && transcribeWaiters.length === 0) {
    activeTranscribeCount++;
    return Promise.resolve(makeReleaser());
  }

  return new Promise<() => void>((resolve, reject) => {
    const waiter: TranscribeWaiter = {
      id: queueId,
      signal,
      resolve: () => resolve(makeReleaser()),
      reject,
      onQueueChange,
    };

    const onAbort = () => {
      const idx = transcribeWaiters.indexOf(waiter);
      if (idx >= 0) {
        transcribeWaiters.splice(idx, 1);
        notifyTranscribeWaiters();
      }
      reject(new TranscriptionSkippedError());
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
    }

    transcribeWaiters.push(waiter);
    notifyTranscribeWaiters();
    pumpTranscribeQueue();
  });
}

export class TranscriptionSkippedError extends Error {
  constructor() {
    super("transcription skipped by user");
    this.name = "AbortError";
  }
}

export function isTranscriptionSkippedError(err: unknown): boolean {
  return err instanceof TranscriptionSkippedError || (err instanceof Error && err.name === "AbortError");
}

async function extractAudio(mediaPath: string, wavPath: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new TranscriptionSkippedError();
  try {
    await execFileAsync(
      "ffmpeg",
      ["-y", "-v", "error", ...LOCAL_MEDIA_INPUT, "-i", mediaPath, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wavPath],
      { maxBuffer: 10 * 1024 * 1024, timeout: 30 * 60_000, signal }
    );
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new TranscriptionSkippedError();
    }
    const stderr = (err as { stderr?: string }).stderr || "";
    throw new Error(`failed to extract audio: ${lastLine(stderr) || (err as Error).message}`);
  }
  if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 2000) {
    throw new Error("video has no usable audio track");
  }
}

interface RawWord {
  w?: unknown;
  start?: unknown;
  end?: unknown;
}
interface RawSegment {
  start?: unknown;
  end?: unknown;
  text?: unknown;
  words?: RawWord[];
}
interface RawResult {
  language?: unknown;
  duration?: unknown;
  vad?: unknown;
  segments?: RawSegment[];
}

/** Converts the Python script JSON to a Transcript, discarding invalid entries. */
export function parseWhisperOutput(stdout: string, fallbackDuration: number): Transcript {
  let raw: RawResult;
  try {
    raw = JSON.parse(stdout) as RawResult;
  } catch {
    throw new Error("invalid Whisper output (JSON could not be parsed)");
  }
  const num = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };

  const segments: TranscriptSegment[] = [];
  for (const s of raw.segments ?? []) {
    const start = num(s.start);
    const end = num(s.end);
    const text = String(s.text ?? "").trim();
    if (start === null || end === null || !text || end < start) continue;
    const words: TranscriptWord[] = [];
    for (const w of s.words ?? []) {
      const ws = num(w.start);
      const we = num(w.end);
      const token = String(w.w ?? "").trim();
      if (ws === null || we === null || !token) continue;
      words.push({ w: token, start: ws, end: Math.max(ws, we) });
    }
    segments.push({ start, end: Math.max(start + 0.05, end), text, words });
  }

  const duration = num(raw.duration) ?? fallbackDuration;
  return {
    language: typeof raw.language === "string" && raw.language ? raw.language : "und",
    duration: Math.max(duration, segments[segments.length - 1]?.end ?? 0),
    source: "whisper",
    segments,
  };
}

function runPython(
  args: string[],
  timeoutMs: number,
  onLog?: (text: string, level?: "info" | "warn") => void,
  signal?: AbortSignal,
  onProgress?: (pct: number, audioSec: number, totalSec: number) => void
): Promise<{ stdout: string; stderr: string }> {
  if (signal?.aborted) {
    return Promise.reject(new TranscriptionSkippedError());
  }
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    let lineBuf = "";
    let timedOut = false;
    let aborted = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const flushLine = (raw: string) => {
      const clean = raw.replace(/\s+/g, " ").trim();
      if (!clean || clean.length < 3) return;
      const progMatch = clean.match(/^PROGRESS\s+([\d.]+)\s+([\d.]+)$/);
      if (progMatch) {
        const audioSec = Number(progMatch[1]);
        const totalSec = Number(progMatch[2]);
        if (Number.isFinite(audioSec) && Number.isFinite(totalSec) && totalSec > 0) {
          const pct = Math.max(0, Math.min(100, (audioSec / totalSec) * 100));
          onProgress?.(pct, audioSec, totalSec);
        }
        return;
      }
      // Ignore pure carriage-return percentage bars without informative text
      if (/^[\d.%|\s/[\]:-]+$/.test(clean)) return;
      const lvl = /fail|error|without vad|retry|warn/i.test(clean) ? "warn" : "info";
      onLog?.(`whisper: ${clean.slice(0, 240)}`, lvl);
    };

    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => {
      const chunk = d.toString();
      err += chunk;
      if (err.length > 20_000) err = err.slice(-10_000);
      lineBuf += chunk;
      const parts = lineBuf.split(/\r?\n|\r/);
      lineBuf = parts.pop() || "";
      for (const p of parts) flushLine(p);
    });
    child.on("error", (e) => {
      cleanup();
      reject(aborted ? new TranscriptionSkippedError() : e);
    });
    child.on("close", (code) => {
      cleanup();
      if (lineBuf) flushLine(lineBuf);
      if (aborted) {
        reject(new TranscriptionSkippedError());
        return;
      }
      if (timedOut) {
        reject(new Error(`transcription exceeded timeout of ${Math.round(timeoutMs / 1000)}s`));
        return;
      }
      if (code !== 0) {
        reject(new Error(lastLine(err) || `whisper exited with code ${code}`));
        return;
      }
      resolve({ stdout: Buffer.concat(out).toString("utf-8"), stderr: err });
    });
  });
}

/**
 * Transcribes the file audio with faster-whisper.
 * Throws an error if anything fails; never returns invented text.
 */
export async function transcribeWithWhisper(
  mediaPath: string,
  duration: number,
  opts: {
    queueId?: string;
    language?: string;
    initialPrompt?: string;
    signal?: AbortSignal;
    onQueueChange?: (position: number, totalWaiting: number) => void;
    onStage?: (msg: string) => void;
    onProgress?: (pct: number, audioSec: number, totalSec: number) => void;
    onLog?: (text: string, level?: "info" | "warn") => void;
  } = {}
): Promise<Transcript> {
  const release = await acquireTranscribeSlot(opts.queueId || "", opts.signal, opts.onQueueChange);
  try {
    if (opts.signal?.aborted) {
      throw new TranscriptionSkippedError();
    }
    const tmp = path.join(
      os.tmpdir(),
      `cutso-whisper-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`
    );
    try {
      opts.onStage?.("extracting-audio");
      opts.onLog?.("ffmpeg: extracting 16 kHz mono WAV audio...");
      await extractAudio(mediaPath, tmp, opts.signal);
      const wavMb = (fs.statSync(tmp).size / 1_048_576).toFixed(1);
      opts.onLog?.(`ffmpeg: audio extracted (${wavMb} MB)`);

      if (opts.signal?.aborted) {
        throw new TranscriptionSkippedError();
      }
      opts.onStage?.("transcribing");
      const targetLang = opts.language || WHISPER_LANGUAGE;
      opts.onLog?.(`faster-whisper: starting model=${WHISPER_MODEL}, lang=${targetLang}, threads=${WHISPER_THREADS}`);
      fs.mkdirSync(WHISPER_DIR, { recursive: true });
      const timeoutMs = (WHISPER_TIMEOUT > 0 ? WHISPER_TIMEOUT : Math.max(900, Math.ceil(duration * 4))) * 1000;
      const started = Date.now();
      const pyArgs = [
        SCRIPT_PATH,
        tmp,
        "--model",
        WHISPER_MODEL,
        "--language",
        targetLang,
        "--threads",
        String(WHISPER_THREADS),
        "--beam",
        String(WHISPER_BEAM),
        "--model-dir",
        WHISPER_DIR,
      ];
      const cleanPrompt = String(opts.initialPrompt || "").replace(/\s+/g, " ").trim().slice(0, 220);
      if (cleanPrompt) {
        pyArgs.push("--initial-prompt", cleanPrompt);
      }
      const { stdout, stderr } = await runPython(
        pyArgs,
        timeoutMs,
        opts.onLog,
        opts.signal,
        opts.onProgress
      );
      const tr = parseWhisperOutput(stdout, duration);
      const words = tr.segments.reduce((n, s) => n + s.words.length, 0);
      const took = Math.round((Date.now() - started) / 1000);
      const summary = `faster-whisper: ${tr.segments.length} segments, ${words} words, lang=${tr.language}, ${took}s${
        stderr.includes("without VAD") ? " (retried without VAD)" : ""
      }`;
      opts.onLog?.(summary);
      log.info(
        "whisper",
        `ok: ${tr.segments.length} segments, ${words} words, language=${tr.language}, ${took}s${
          stderr.includes("without VAD") ? " (retried without VAD)" : ""
        }`
      );
      return tr;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  } finally {
    release();
  }
}
