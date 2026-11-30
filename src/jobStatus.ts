import { isAdmin, publicRenderUrl } from "./auth.js";
import { clipView } from "./clipOptions.js";
import { sql } from "./database.js";
import { findLatestVideoJob, findRenderJob } from "./mediaFiles.js";
import { getThumbnailProxyUrl } from "./mediaProbe.js";
import { getRenderQueueInfo, getVideoQueueInfo } from "./mediaQueues.js";
import {
  jobDownloadTelemetry,
  jobTranscriptionTelemetry,
  waitForKeyCondition,
} from "./runtimeState.js";
import {
  db,
  now,
  type Clip,
  type Job,
  type JobLogEntry,
  type Render,
  type Video,
} from "./store.js";
import { hasWhisperCached } from "./transcribe.js";
import {
  getRenderWarnings,
  sanitizeErrorForUser,
  sanitizeMessageForUser,
  sanitizeWarningForUser,
} from "./userSanitize.js";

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

export function videoLanguageInfo(video: Video, includeDetails = false) {
  const transcript = sql().prepare("SELECT language, source FROM transcripts WHERE video_id = ?").get(video.id);
  return {
    audio_language: video.audio_language ?? null,
    caption_language: transcript?.language ?? null,
    caption_source: !includeDetails && transcript?.source === "whisper" ? "automatic" : transcript?.source ?? null,
  };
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
