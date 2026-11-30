import fs from "node:fs";
import path from "node:path";
import { resolveClipCreditsText, sanitizeClipOptions } from "./clipOptions.js";
import { RENDERS_DIR, ensureDirs } from "./config.js";
import { onCommit } from "./database.js";
import { lastLine, log } from "./log.js";
import { cleanupPartialRenderFiles, setJob } from "./mediaFiles.js";
import { cancelQueuedOrActiveEntity, enqueueRenderTask } from "./mediaQueues.js";
import { renderClip } from "./render.js";
import {
  assertAcceptingNewJobs,
  emitStateChange,
  isShutdownError,
  isShuttingDown,
} from "./runtimeState.js";
import { analyzeFraming, DEFAULT_FACE_MIN_HEIGHT, DEFAULT_MIN_SEGMENT, reframeExternally, SMART_FRAMING_REVISION } from "./smartFraming.js";
import {
  db,
  newId,
  now,
  transaction,
  type Clip,
  type ClipRenderOptions,
  type Job,
  type LayoutSegment,
} from "./store.js";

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

export async function processRenderJob(renderId: string, jobId: string, workerSignal?: AbortSignal): Promise<void> {
  const r = db.renders.get(renderId);
  const job = db.jobs.get(jobId);
  const clip = r ? db.clips.get(r.clip_id) : undefined;
  const video = clip ? db.videos.get(clip.video_id) : undefined;
  if (!r || !job || !clip || !video) return;

  if (workerSignal?.aborted || isShuttingDown()) {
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
      isShuttingDown() ||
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

  enqueueRenderTask(rid, jid, (sig) => processRenderJob(rid, jid, sig));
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
