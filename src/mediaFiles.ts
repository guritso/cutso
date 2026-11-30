import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { RENDERS_DIR, VIDEOS_DIR } from "./config.js";
import { LOCAL_MEDIA_INPUT } from "./mediaInput.js";
import { emitKeysForJob, emitStateChange } from "./runtimeState.js";
import {
  db,
  findEntityJob,
  now,
  transaction,
  type Job,
  type JobLogEntry,
  type Video,
} from "./store.js";

const execFileAsync = promisify(execFile);
const MAX_JOB_LOGS = 200;

export async function isValidLocalMedia(filePath: string, expectedDuration?: number): Promise<boolean> {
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

export function cleanupPartialVideoFiles(vDir: string): void {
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

export function cleanupPartialRenderFiles(renderId: string): void {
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

export async function probeLocalMedia(filePath: string): Promise<{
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
    return {
      duration: Number.isFinite(duration) && duration > 0 ? duration : 60,
      resolution: height ? `${height}p` : null,
      audioLanguage,
    };
  } catch {
    throw new Error("Unsupported or invalid media file.");
  }
}

export async function extractThumbnail(videoPath: string, thumbPath: string, duration: number): Promise<boolean> {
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

export function setJob(job: Job, progress: number, message: string): void {
  if (db.jobs.get(job.id)?.status === "cancelled") return;
  job.progress = Math.max(0, Math.min(100, Math.round(progress)));
  job.message = message;
  job.updated_at = now();
  db.jobs.update(job);
  emitStateChange(...emitKeysForJob(job));
}

export function findLatestVideoJob(videoId: string): Job | undefined {
  return findEntityJob("analyze", videoId);
}

export function findRenderJob(renderId: string): Job | undefined {
  return findEntityJob("render", renderId);
}
