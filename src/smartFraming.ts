import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createInterface } from "node:readline";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PYTHON_BIN } from "./config.js";
import type { LayoutSegment, SmartFramingEngine, SmartFramingOptions } from "./models.js";
import { LOCAL_MEDIA_INPUT } from "./mediaInput.js";

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../scripts/smart_framing.py", import.meta.url));
const SAMPLES_PER_SECOND = 2;
export const SMART_FRAMING_REVISION = 2;
export const DEFAULT_FACE_MIN_HEIGHT = 0.1;
export const DEFAULT_MIN_SEGMENT = 2;

export function sanitizeSmartFraming(raw: Record<string, unknown>, out: SmartFramingOptions): void {
  if (raw.smart_framing != null) {
    if (raw.smart_framing !== "auto" && raw.smart_framing !== "off") {
      throw new Error('smart_framing must be "off" or "auto"');
    }
    out.smart_framing = raw.smart_framing;
  }
  for (const key of ["face_min_height", "min_segment"] as const) {
    if (raw[key] == null) continue;
    const value = Number(raw[key]);
    if (!Number.isFinite(value) || value <= 0 || (key === "face_min_height" && value > 1)) {
      throw new Error(key === "face_min_height"
        ? "face_min_height must be greater than 0 and at most 1"
        : "min_segment must be greater than 0 seconds");
    }
    out[key] = value;
  }
}

interface FaceSamples {
  width: number;
  height: number;
  centers: (number | null)[];
}

export function buildLayout(samples: FaceSamples, duration: number, minSegment: number): LayoutSegment[] {
  const runs: { from: number; to: number; fill: boolean }[] = [];
  const centers = samples.centers.slice(0, Math.ceil(duration * SAMPLES_PER_SECOND));
  const visible = centers.map((x) => Number(x !== null));
  for (let i = 0; i < visible.length; i++) {
    const left = visible[i - 1] ?? visible[i];
    const right = visible[i + 1] ?? visible[i];
    const fill = left + visible[i] + right >= 2;
    const from = i / SAMPLES_PER_SECOND;
    const to = Math.min(duration, (i + 1) / SAMPLES_PER_SECOND);
    const previous = runs.at(-1);
    if (previous?.fill === fill) previous.to = to;
    else runs.push({ from, to, fill });
  }
  runs[runs.length - 1].to = duration;

  // Remove the shortest run first so an isolated bad sample cannot absorb a longer run.
  while (runs.length > 1) {
    let shortest = 0;
    for (let i = 1; i < runs.length; i++) {
      if (runs[i].to - runs[i].from < runs[shortest].to - runs[shortest].from) shortest = i;
    }
    const run = runs[shortest];
    if (run.to - run.from >= minSegment) break;
    const previous = runs[shortest - 1];
    const next = runs[shortest + 1];
    if (previous && next) {
      previous.to = next.to;
      runs.splice(shortest, 2);
    } else {
      if (previous) previous.to = run.to;
      if (next) next.from = run.from;
      runs.splice(shortest, 1);
    }
  }

  const cropWidth = (samples.height * 9 / 16) / samples.width;
  // The renderer multiplies crop_x by the available horizontal travel.
  return runs.map(({ from, to, fill }) => {
    if (!fill) return { from, to, mode: "blur" };
    const firstSample = Math.ceil(from * SAMPLES_PER_SECOND);
    const lastSample = Math.ceil(to * SAMPLES_PER_SECOND);
    const positions = centers.slice(firstSample, lastSample)
      .filter((x): x is number => x !== null).sort((a, b) => a - b);
    const mid = Math.floor(positions.length / 2);
    const center = positions.length ? (positions[mid] + positions[Math.ceil(positions.length / 2) - 1]) / 2 : 0.5;
    const crop_x = cropWidth >= 1 ? 0.5 : Math.max(0, Math.min(1, (center - cropWidth / 2) / (1 - cropWidth)));
    return { from, to, mode: "fill", crop_x };
  });
}

export async function analyzeFraming(
  videoPath: string, start: number, end: number,
  faceMinHeight: number, minSegment: number, signal?: AbortSignal
): Promise<LayoutSegment[]> {
  const duration = end - start;
  const { stdout } = await execFileAsync(
    PYTHON_BIN,
    [
      SCRIPT, path.resolve(videoPath),
      start.toFixed(6), duration.toFixed(6), String(faceMinHeight), String(SAMPLES_PER_SECOND),
    ],
    { signal, timeout: Math.max(30_000, Math.ceil(duration * 1000)) }
  );
  return buildLayout(JSON.parse(stdout) as FaceSamples, duration, minSegment);
}

function runFramingEngine(
  command: string, args: string[], cwd: string, signal?: AbortSignal, onLine?: (line: string) => void
): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!signal?.aborted) onLine?.(line);
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    let timedOut = false;
    const kill = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    };
    const timeout = setTimeout(() => { timedOut = true; kill(); }, 30 * 60_000);
    signal?.addEventListener("abort", kill, { once: true });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", kill);
      if (signal?.aborted) reject(signal.reason);
      else if (timedOut) reject(new Error("External smart framing timed out."));
      else if (code !== 0) reject(new Error(stderr.trim().split("\n").at(-1) || "External smart framing failed."));
      else resolve();
    });
  });
}

export async function reframeExternally(
  engine: Exclude<SmartFramingEngine, "builtin">,
  videoPath: string,
  start: number,
  duration: number,
  signal?: AbortSignal,
  onProgress?: (progress: number, message: string) => void
): Promise<{ splitRanges: number[][]; file: string; cleanup: () => Promise<void> }> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cutso-framing-"));
  const cleanup = () => fs.rm(directory, { recursive: true, force: true });
  const input = path.join(directory, "input.mp4");
  const output = path.join(directory, "output.mp4");
  try {
    onProgress?.(15, "preparing framing input");
    await runFramingEngine("ffmpeg", [
      "-nostdin", "-v", "error", "-nostats", "-progress", "pipe:1", "-ss", start.toFixed(3), ...LOCAL_MEDIA_INPUT, "-i", path.resolve(videoPath),
      "-t", duration.toFixed(3), "-map", "0:v:0", "-an", "-vf", "fps=30",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p",
      input,
    ], directory, signal, (line) => {
      const match = /^out_time_us=(\d+)$/.exec(line);
      if (match) onProgress?.(15 + Math.min(10, Math.floor(Number(match[1]) / (duration * 1e6) * 10)), "preparing framing input");
    });
    if (engine === "pyautoflip") {
      onProgress?.(25, "starting smart framing");
      let progress = 25;
      await runFramingEngine(process.env.CUTSO_PYAUTOFLIP_BIN || "pyautoflip", [
        "reframe", "-i", input, "-o", output, "--aspect-ratio", "9:16", "--method", "saliency",
      ], directory, signal, (line) => {
        if (line === "cutso_analyzing") onProgress?.(progress, "analyzing framing");
        const match = /^cutso_frames=(\d+)$/.exec(line);
        if (match) {
          progress = 25 + Math.min(49, Math.floor(Number(match[1]) / (duration * 30) * 50));
          onProgress?.(progress, "reframing video");
        }
      });
    }
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,duration",
      "-of", "json", ...LOCAL_MEDIA_INPUT, output,
    ], { signal, timeout: 10_000 });
    const stream = JSON.parse(stdout).streams?.[0];
    if (!stream || Math.abs(stream.width / stream.height - 9 / 16) > 0.02 ||
        !Number.isFinite(Number(stream.duration)) || Math.abs(Number(stream.duration) - duration) > 0.25) {
      throw new Error("The framing engine returned an invalid video shape or duration.");
    }
    let splitRanges: number[][] = [];
    const layout = await fs.readFile(path.join(directory, "cutso-layout.json"), "utf8").catch(() => "");
    if (layout) splitRanges = JSON.parse(layout);
    return { file: output, splitRanges, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
