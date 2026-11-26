import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PYTHON_BIN } from "./config.js";
import type { LayoutSegment, SmartFramingOptions } from "./models.js";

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
