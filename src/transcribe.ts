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

const execFileAsync = promisify(execFile);

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "transcribe.py"
);

let availableCache: boolean | null = null;
let lastCheckAt = 0;

/** True quando python3 + faster-whisper estão instalados. Só cacheia o resultado positivo. */
export async function hasWhisper(): Promise<boolean> {
  if (availableCache) return true;
  if (Date.now() - lastCheckAt < 30_000 && availableCache === false) return false;
  lastCheckAt = Date.now();
  try {
    if (!fs.existsSync(SCRIPT_PATH)) throw new Error(`script não encontrado: ${SCRIPT_PATH}`);
    await execFileAsync(PYTHON_BIN, ["-c", "import faster_whisper"], { timeout: 20_000 });
    availableCache = true;
  } catch (err) {
    availableCache = false;
    log.warn("whisper", "faster-whisper indisponível", err);
  }
  return availableCache;
}

export function whisperInfo(): { model: string; language: string } {
  return { model: WHISPER_MODEL, language: WHISPER_LANGUAGE };
}

// Uma transcrição por vez: evita saturar a CPU quando vários vídeos entram juntos.
let chain: Promise<unknown> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

async function extractAudio(mediaPath: string, wavPath: string): Promise<void> {
  try {
    await execFileAsync(
      "ffmpeg",
      ["-y", "-v", "error", "-i", mediaPath, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wavPath],
      { maxBuffer: 10 * 1024 * 1024, timeout: 30 * 60_000 }
    );
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr || "";
    throw new Error(`falha ao extrair o áudio: ${lastLine(stderr) || (err as Error).message}`);
  }
  if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 2000) {
    throw new Error("o vídeo não tem trilha de áudio utilizável");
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

/** Converte o JSON do script Python em Transcript, descartando entradas inválidas. */
export function parseWhisperOutput(stdout: string, fallbackDuration: number): Transcript {
  let raw: RawResult;
  try {
    raw = JSON.parse(stdout) as RawResult;
  } catch {
    throw new Error("saída inválida do Whisper (JSON não pôde ser lido)");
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

function runPython(args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
      if (err.length > 20_000) err = err.slice(-10_000);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`a transcrição excedeu o tempo limite de ${Math.round(timeoutMs / 1000)}s`));
        return;
      }
      if (code !== 0) {
        reject(new Error(lastLine(err) || `whisper terminou com código ${code}`));
        return;
      }
      resolve({ stdout: Buffer.concat(out).toString("utf-8"), stderr: err });
    });
  });
}

/**
 * Transcreve o áudio do arquivo com faster-whisper.
 * Lança erro (nunca devolve texto inventado) se algo falhar.
 */
export function transcribeWithWhisper(
  mediaPath: string,
  duration: number,
  opts: { language?: string; onStage?: (msg: string) => void } = {}
): Promise<Transcript> {
  return enqueue(async () => {
    const tmp = path.join(
      os.tmpdir(),
      `cutso-whisper-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`
    );
    try {
      opts.onStage?.("extracting-audio");
      await extractAudio(mediaPath, tmp);

      opts.onStage?.("transcribing");
      fs.mkdirSync(WHISPER_DIR, { recursive: true });
      const timeoutMs = (WHISPER_TIMEOUT > 0 ? WHISPER_TIMEOUT : Math.max(900, Math.ceil(duration * 4))) * 1000;
      const started = Date.now();
      const { stdout, stderr } = await runPython(
        [
          SCRIPT_PATH,
          tmp,
          "--model",
          WHISPER_MODEL,
          "--language",
          opts.language || WHISPER_LANGUAGE,
          "--threads",
          String(WHISPER_THREADS),
          "--beam",
          String(WHISPER_BEAM),
          "--model-dir",
          WHISPER_DIR,
        ],
        timeoutMs
      );
      const tr = parseWhisperOutput(stdout, duration);
      const words = tr.segments.reduce((n, s) => n + s.words.length, 0);
      log.info(
        "whisper",
        `ok: ${tr.segments.length} trechos, ${words} palavras, idioma=${tr.language}, ${Math.round(
          (Date.now() - started) / 1000
        )}s${stderr.includes("sem VAD") ? " (repetido sem VAD)" : ""}`
      );
      return tr;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });
}
