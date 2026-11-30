import fs from "node:fs";
import path from "node:path";
import { isAiConfigured, resolveAiConfig, selectClipsWithAI, truncateClean } from "./ai.js";
import { matchesCaptionLanguage } from "./captionLanguage.js";
import { clipView, resolveClipCreditsText, sanitizeClipOptions } from "./clipOptions.js";
import { VIDEOS_DIR, ensureDirs } from "./config.js";
import { onCommit } from "./database.js";
import {
  buildGenericVideoLogs,
  estimateJobEtaSeconds,
  getJobSnapshot,
  getRenderProgressInfo,
  getVideoProgressInfo,
  listClips,
  resolveAnalysisEngine,
  sanitizeRenderForUser,
  sanitizeVideoForUser,
  videoLanguageInfo,
  waitForJob,
  waitForVideo,
} from "./jobStatus.js";
import { log } from "./log.js";
import {
  appendLog,
  cleanupPartialRenderFiles,
  cleanupPartialVideoFiles,
  extractThumbnail,
  findLatestVideoJob,
  findRenderJob,
  isValidLocalMedia,
  probeLocalMedia,
  setJob,
} from "./mediaFiles.js";
import {
  downloadThumbnail,
  ensureSupportedVideoUrl,
  fetchSafeImageBuffer,
  getThumbnailProxyUrl,
  probeUrlMetadata,
  verifiedProbeCache,
  verifyThumbnailProxyToken,
  type MediaProbe,
} from "./mediaProbe.js";
import {
  acquireDownloadSlot,
  activeWorkers,
  cancelQueuedOrActiveEntity,
  enqueueRenderTask,
  enqueueVideoTask,
  getConcurrencySettings,
  getDownloadConcurrency,
  getRenderConcurrency,
  getRenderQueueInfo,
  getSystemStatus,
  getTranscribeConcurrency,
  getVideoQueueInfo,
  resetQueuesForTest,
  syncConcurrencyFromSettings,
  updateConcurrencySettings,
} from "./mediaQueues.js";
import { extractYouTubeId } from "./net.js";
import { deleteRender, processRenderJob, startRender } from "./renderPipeline.js";
import {
  MaintenanceModeError,
  ShutdownInterruptedError,
  activeTranscriptions,
  assertAcceptingNewJobs,
  emitStateChange,
  getShutdownPromise,
  isMaintenanceMode,
  isShutdownError,
  isShuttingDown,
  jobDownloadTelemetry,
  setMaintenanceMode,
  setShutdownPromise,
  setShuttingDown,
  waitForKeyCondition,
  type DownloadProgress,
} from "./runtimeState.js";
import { startScheduler, stopScheduler } from "./scheduler.js";
import { selectClips, type SelectedClip } from "./select.js";
import { DEFAULT_FACE_MIN_HEIGHT, DEFAULT_MIN_SEGMENT } from "./smartFraming.js";
import {
  db,
  newId,
  now,
  transaction,
  type AnalysisOptions,
  type Clip,
  type Job,
  type Render,
  type Transcript,
  type Video,
} from "./store.js";
import {
  embeddedCaptions,
  importYouTubeCaptions,
  localizeCaptions,
  runWhisper,
  skipTranscription,
  transcribeMedia,
} from "./subtitles.js";
import {
  buildTranscriptFromPlainText,
  patchTranscriptSegments,
} from "./transcriptUtils.js";
import {
  getAiGenerationError,
  getRenderWarnings,
  sanitizeErrorForUser,
  sanitizeMessageForUser,
  sanitizeWarningForUser,
} from "./userSanitize.js";
import {
  DownloadMediaError,
  UnsupportedVideoUrlError,
  assertValidVideoCandidateUrl,
  downloadMediaWithYtDlp,
  translateDownloadError,
  tryDownloadDirectMedia,
} from "./ytDlp.js";

export {
  MaintenanceModeError,
  ShutdownInterruptedError,
  UnsupportedVideoUrlError,
  appendLog,
  assertAcceptingNewJobs,
  assertValidVideoCandidateUrl,
  buildGenericVideoLogs,
  buildTranscriptFromPlainText,
  deleteRender,
  downloadThumbnail,
  emitStateChange,
  ensureSupportedVideoUrl,
  estimateJobEtaSeconds,
  fetchSafeImageBuffer,
  findLatestVideoJob,
  findRenderJob,
  getAiGenerationError,
  getConcurrencySettings,
  getDownloadConcurrency,
  getJobSnapshot,
  getRenderConcurrency,
  getRenderProgressInfo,
  getRenderQueueInfo,
  getRenderWarnings,
  getSystemStatus,
  getThumbnailProxyUrl,
  getTranscribeConcurrency,
  getVideoProgressInfo,
  getVideoQueueInfo,
  isMaintenanceMode,
  isShutdownError,
  isShuttingDown,
  listClips,
  patchTranscriptSegments,
  probeUrlMetadata,
  resetQueuesForTest,
  resolveAnalysisEngine,
  resolveClipCreditsText,
  sanitizeClipOptions,
  sanitizeErrorForUser,
  sanitizeMessageForUser,
  sanitizeRenderForUser,
  sanitizeVideoForUser,
  sanitizeWarningForUser,
  setMaintenanceMode,
  skipTranscription,
  startRender,
  startScheduler,
  stopScheduler,
  syncConcurrencyFromSettings,
  translateDownloadError,
  updateConcurrencySettings,
  verifyThumbnailProxyToken,
  videoLanguageInfo,
  waitForJob,
  waitForKeyCondition,
  waitForVideo,
  type MediaProbe,
};

const IN_PROGRESS = ["queued", "downloading", "transcribing"];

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

function videosFromSource(url: string): Video[] {
  const youtubeId = extractYouTubeId(url);
  return youtubeId ? db.videos.where("youtube_id", youtubeId) : db.videos.where("source_url", url);
}

function reusableTranscriptTiming(video: Video, forceWhisper: boolean): boolean {
  const transcript = db.transcripts.get(video.id);
  if (forceWhisper && transcript?.source !== "whisper") return false;
  // Older YouTube transcripts distribute words over the entire display cue.
  return !(video.youtube_id && transcript?.source === "youtube" && !transcript.caption_format);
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
  if (workerSignal?.aborted || isShuttingDown()) {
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
    if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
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
        if (workerSignal?.aborted || isShuttingDown()) return;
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
        if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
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
          if (workerSignal?.aborted || isShuttingDown()) return;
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
    if (isShutdownError(err) || workerSignal?.aborted || isShuttingDown()) {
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
    if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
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
    if (isShutdownError(err) || workerSignal?.aborted || isShuttingDown()) {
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
    if (isShutdownError(err) || workerSignal?.aborted || isShuttingDown()) {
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
  if (isShuttingDown()) return { resumed_videos: 0, resumed_renders: 0 };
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
    enqueueRenderTask(r.id, job.id, (sig) => processRenderJob(r.id, job.id, sig));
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
  const existing = getShutdownPromise();
  if (existing) return existing;
  const promise = (async () => {
    setShuttingDown(true);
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
  setShutdownPromise(promise);
  return promise;
}
