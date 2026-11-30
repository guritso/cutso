import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveAiConfig, translateCaptionBatch } from "./ai.js";
import { matchesCaptionLanguage, pendingCaptionWarning, translatedTranscript, youtubeCaptionTracks } from "./captionLanguage.js";
import { checkPotProvider, getMediaCookies, getYouTubeCookieHeader, youtubeConsentCookies } from "./cookies.js";
import { onCommit } from "./database.js";
import { log } from "./log.js";
import { appendLog, setJob } from "./mediaFiles.js";
import { LOCAL_MEDIA_INPUT } from "./mediaInput.js";
import { assertVideoSourceUrl, fetchMediaUrl, ytDlpEnv } from "./mediaNetwork.js";
import { extractDurationFromWatchHtml, fetchYouTubePlayerJson, fetchYouTubeWatchHtml } from "./mediaProbe.js";
import { syncConcurrencyFromSettings } from "./mediaQueues.js";
import { extractYouTubeId } from "./net.js";
import {
  ShutdownInterruptedError,
  activeTranscriptions,
  combineAbortSignals,
  emitStateChange,
  isShutdownError,
  isShuttingDown,
  jobTranscriptionTelemetry,
} from "./runtimeState.js";
import {
  db,
  findEntityJob,
  now,
  transaction,
  type Job,
  type Transcript,
  type TranscriptSegment,
  type TranscriptWord,
  type Video,
} from "./store.js";
import { hasWhisper, isTranscriptionSkippedError, transcribeWithWhisper } from "./transcribe.js";
import { decodeXmlEntities, parseSubtitleFileToTranscript } from "./transcriptUtils.js";
import { hasYtDlp, isYouTubeHost, withYtDlpArgs, ytDlpDownloadReason, ytDlpVideoUrl } from "./ytDlp.js";
import { parseYouTubeJson3 } from "./youtubeCaptions.js";

const execFileAsync = promisify(execFile);

function extractJsonArrayAfterKey(text: string, key: string): unknown[] | null {
  const idx = text.indexOf(`"${key}":`);
  if (idx === -1) return null;
  const start = text.indexOf("[", idx + key.length + 3);
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length && i - start < 200_000; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1));
          return Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export async function fetchYouTubeTranscript(
  url: string,
  userId?: number,
  workerSignal?: AbortSignal,
  target?: string,
  report?: (message: string, level: "info" | "warn") => void
): Promise<Transcript | null> {
  const ytId = extractYouTubeId(url);
  if (!ytId) return null;
  if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
  try {
    const cookieHeader = getYouTubeCookieHeader(userId);
    const html = await fetchYouTubeWatchHtml(ytId, userId, workerSignal, cookieHeader);
    let duration = html ? extractDurationFromWatchHtml(html) : 0;
    let tracks: Array<{ baseUrl?: string; languageCode?: string; kind?: string }> = [];

    if (html) {
      const parsedTracks = extractJsonArrayAfterKey(html, "captionTracks");
      if (parsedTracks) {
        tracks = parsedTracks as typeof tracks;
      }
    }

    if (!tracks.length) {
      const player = await fetchYouTubePlayerJson(ytId, userId, workerSignal, cookieHeader);
      if (player) {
        if (!duration && player.duration > 0) duration = player.duration;
        if (player.captionTracks?.length) tracks = player.captionTracks;
      }
    }
    if (!tracks.length) return null;

    const track =
      tracks.find(t => matchesCaptionLanguage(t.languageCode, target) && t.kind !== "asr") ||
      tracks.find(t => matchesCaptionLanguage(t.languageCode, target));

    if (!track?.baseUrl || !isYouTubeHost(assertVideoSourceUrl(track.baseUrl).hostname)) return null;

    const capCombo = combineAbortSignals(AbortSignal.timeout(8000), workerSignal);
    const captionUrl = new URL(track.baseUrl);
    captionUrl.searchParams.set("fmt", "json3");
    const capRes = await fetchMediaUrl(captionUrl.toString(), {
      headers: {
        Cookie: cookieHeader,
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      },
      signal: capCombo.signal,
    }).finally(() => capCombo.cleanup());
    if (!capRes.ok) {
      await capRes.body?.cancel();
      report?.(`Caption download failed (${track.languageCode}): HTTP ${capRes.status}`, "warn");
      return null;
    }
    const xml = await capRes.text();
    const json3 = parseYouTubeJson3(xml, track.languageCode || "und", duration);
    if (json3) {
      report?.(`Loaded YouTube caption track ${track.languageCode} (json3)`, "info");
      return { ...json3, shareable: cookieHeader === youtubeConsentCookies };
    }

    const segments: TranscriptSegment[] = [];
    const re = /<text start="([\d.]+)" dur="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
      const start = Number(m[1]);
      const dur = Number(m[2]);
      const text = decodeXmlEntities(m[3].replace(/<[^>]+>/g, " "));
      if (!text) continue;
      const end = start + Math.max(0.2, dur);
      const parts = text.split(/\s+/).filter(Boolean);
      const wDur = (end - start) / Math.max(parts.length, 1);
      segments.push({
        start,
        end,
        text,
        words: parts.map((w, i) => ({
          w,
          start: start + i * wDur,
          end: start + (i + 1) * wDur,
        })),
      });
    }

    // Fallback for timedtext format 3 (<p t="ms" d="ms">...<s>word</s></p>)
    if (!segments.length && xml.includes("<p ")) {
      const pRe = /<p\b[^>]*\bt="(\d+)"[^>]*\bd="(\d+)"[^>]*>([\s\S]*?)<\/p>/g;
      let pm: RegExpExecArray | null;
      while ((pm = pRe.exec(xml)) !== null) {
        const start = Number(pm[1]) / 1000;
        const dur = Math.max(0.2, Number(pm[2]) / 1000);
        const end = start + dur;
        const rawInner = pm[3];
        const text = decodeXmlEntities(rawInner.replace(/<[^>]+>/g, " "));
        if (!text) continue;

        const words: TranscriptWord[] = [];
        const sRe = /<s\b(?:[^>]*\bt="(\d+)")?[^>]*>([\s\S]*?)<\/s>/g;
        let sm: RegExpExecArray | null;
        const timedTokens: Array<{ start: number; w: string }> = [];
        while ((sm = sRe.exec(rawInner)) !== null) {
          const wText = decodeXmlEntities(sm[2]);
          if (!wText) continue;
          const offsetSec = sm[1] ? Number(sm[1]) / 1000 : 0;
          for (const part of wText.split(/\s+/).filter(Boolean)) {
            timedTokens.push({ start: start + offsetSec, w: part });
          }
        }

        if (timedTokens.length > 0) {
          for (let i = 0; i < timedTokens.length; i++) {
            const ws = Math.max(start, Math.min(end - 0.05, timedTokens[i].start));
            const nextS = i + 1 < timedTokens.length ? timedTokens[i + 1].start : end;
            const we = Math.max(ws + 0.05, Math.min(end, nextS));
            words.push({ w: timedTokens[i].w, start: ws, end: we });
          }
        } else {
          const parts = text.split(/\s+/).filter(Boolean);
          const wDur = (end - start) / Math.max(parts.length, 1);
          parts.forEach((w, i) => {
            words.push({ w, start: start + i * wDur, end: start + (i + 1) * wDur });
          });
        }
        segments.push({ start, end, text, words });
      }
    }

    if (!segments.length) {
      report?.(`Caption download failed (${track.languageCode}): no readable timed text`, "warn");
      return null;
    }
    return {
      language: track.languageCode || "und",
      duration: duration || segments[segments.length - 1].end,
      source: "youtube",
      caption_format: xml.includes("<p ") ? "srv3" : "srv1",
      shareable: cookieHeader === youtubeConsentCookies,
      segments,
    };
  } catch (err) {
    if (isShutdownError(err) || workerSignal?.aborted || isShuttingDown()) {
      throw new ShutdownInterruptedError();
    }
    report?.(`YouTube player caption lookup failed: ${err instanceof Error ? err.name : "request failed"}`, "warn");
    return null;
  }
}

export async function embeddedCaptions(media: string, target: string, duration: number, signal?: AbortSignal): Promise<Transcript | null> {
  const dir = fs.mkdtempSync(path.join(path.dirname(media), "embedded-"));
  try {
    const probe = await execFileAsync("ffprobe", ["-v", "error", "-select_streams", "s",
      "-show_entries", "stream=index:stream_tags=language", "-of", "json", ...LOCAL_MEDIA_INPUT, media], { timeout: 15000, signal });
    const streams: { index: number; tags?: { language?: string } }[] = JSON.parse(probe.stdout).streams ?? [];
    const candidates = streams.map(stream => {
      let language = "und";
      try { language = Intl.getCanonicalLocales(stream.tags?.language ?? "und")[0]; } catch { /* Missing or invalid tag */ }
      return { index: stream.index, language };
    }).sort((a, b) => Number(matchesCaptionLanguage(b.language, target)) - Number(matchesCaptionLanguage(a.language, target)));
    for (const stream of candidates) {
      const file = path.join(dir, "subs." + stream.language + ".srt");
      try {
        await execFileAsync("ffmpeg", ["-v", "error", "-y", ...LOCAL_MEDIA_INPUT, "-i", media, "-map", "0:" + stream.index, file], { timeout: 60000, signal });
        const transcript = parseSubtitleFileToTranscript(file, duration);
        if (transcript) return { ...transcript, source: "embedded" };
      } catch {
        if (signal?.aborted) throw new ShutdownInterruptedError();
        // Image subtitles cannot be converted to text by ffmpeg.
      }
    }
  } catch {
    if (signal?.aborted) throw new ShutdownInterruptedError();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return null;
}

function captionFailure(error: unknown): string {
  const err = error as { stderr?: string; code?: string; killed?: boolean };
  return (err.killed ? "yt-dlp timed out" : ytDlpDownloadReason("", err.stderr || "") || err.code || "yt-dlp failed")
    .replace(/https?:\/\/\S+/g, "[URL]").slice(0, 400);
}

async function downloadSubsWithYtDlp(
  url: string,
  vDir: string,
  fallbackDuration: number,
  userId?: number,
  workerSignal?: AbortSignal,
  target?: string,
  report?: (message: string, level: "info" | "warn") => void
): Promise<Transcript | null> {
  if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
  if (!(await hasYtDlp())) {
    report?.("Caption lookup failed: yt-dlp is unavailable", "warn");
    return null;
  }
  const { hostname } = assertVideoSourceUrl(url);
  const isYouTube = isYouTubeHost(hostname);
  const pot = isYouTube ? await checkPotProvider() : undefined;
  const potUrl = pot?.available ? pot.url : undefined;
  const cookies = getMediaCookies(hostname, userId);
  const hasCookies = Boolean(cookies);
  const strategies: Array<{ useCookies: boolean; extractorArgs?: string; potUrl?: string; ipv4?: boolean }> = potUrl
    ? [{ useCookies: false, potUrl }]
    : [{ useCookies: hasCookies }];
  if (isYouTube) {
    if (potUrl) {
      strategies.push({
        useCookies: false,
        potUrl,
        ipv4: true,
        extractorArgs: "youtube:player_client=mweb,tv_simply,web_safari",
      });
    }
    if (hasCookies) {
      if (potUrl) strategies.push({ useCookies: true, potUrl, ipv4: true });
      strategies.push({
        useCookies: true,
        potUrl,
        ipv4: true,
        extractorArgs: "youtube:player_client=mweb,tv,web_safari,web",
      });
    }
    strategies.push({ useCookies: false, potUrl, ipv4: true, extractorArgs: "youtube:player_client=android_vr,tv_simply,web" });
  }

  const subtitleDir = fs.mkdtempSync(path.join(vDir, "captions-"));
  const cleanupSubs = () => {
    try {
      for (const f of fs.readdirSync(subtitleDir)) {
        if (f.startsWith("subs.")) fs.rmSync(path.join(subtitleDir, f), { force: true });
      }
    } catch {
      // ignore cleanup errors
    }
  };

  try {
    const outTpl = path.join(subtitleDir, "subs.%(ext)s");
    for (const strat of strategies) {
      if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
      cleanupSubs();
      try {
        const transcript = await withYtDlpArgs(strat.useCookies ? cookies : undefined, {
          extractorArgs: strat.extractorArgs, potUrl: strat.potUrl, ipv4: strat.ipv4,
        }, async (baseArgs) => {
          const run = (args: string[]) => execFileAsync("yt-dlp", [...args, ...baseArgs, "--", ytDlpVideoUrl(url)],
            { env: ytDlpEnv(), timeout: 60_000, maxBuffer: 5 * 1024 * 1024, signal: workerSignal });
          let tracks = [{ tag: "pt.*,en.*,es.*", automatic: false }];
          if (isYouTube) {
            const { stdout, stderr } = await run(["--skip-download", "--print", "MANUAL=%(subtitles|)l",
              "--print", "AUTO=%(automatic_captions|)l"]);
            if (!/^MANUAL=/m.test(stdout) || !/^AUTO=/m.test(stdout)) {
              report?.("Caption lookup failed: yt-dlp did not return the track list", "warn");
              return null;
            }
            const tags = (key: string) => stdout.split("\n").find(line => line.startsWith(key))
              ?.slice(key.length).trim().split(", ").filter(Boolean) ?? [];
            const automatic = tags("AUTO=");
            tracks = youtubeCaptionTracks(tags("MANUAL="), automatic, target);
            if (!tracks.length) {
              const warning = stderr.split("\n").find(line => /^(WARNING|ERROR):.*(?:subtitle|caption|429|403|timed out)/i.test(line));
              if (warning) report?.(`Caption lookup incomplete: ${captionFailure({ stderr: warning })}`, "warn");
              else if (!target && (automatic.length || tags("MANUAL=").length)) report?.("Could not identify the original caption language", "warn");
              else report?.(`No matching YouTube caption track (language=${target || "original"})`, "info");
            }
          }
          for (const track of tracks) {
            cleanupSubs();
            const flags = isYouTube
              ? [track.automatic ? "--write-auto-subs" : "--write-subs"]
              : ["--write-subs", "--write-auto-subs"];
            let failure: string | undefined;
            try {
              await run(["--skip-download", ...flags, "--sub-langs", track.tag, "--sub-format", isYouTube ? "json3/srv1/vtt/srt" : "srv1/vtt/srt", "-o", outTpl]);
            } catch (err) {
              workerSignal?.throwIfAborted();
              failure = captionFailure(err);
            }
            // A multi-track download can leave a usable file before a later track fails.
            const files = fs.readdirSync(subtitleDir).filter(file => /^subs\..+\.(json3|srv1|vtt|srt)$/i.test(file));
            if (!isYouTube) {
              const rank = (file: string) => file.startsWith("subs.pt") ? 0 : file.startsWith("subs.en") ? 1 : 2;
              files.sort((a, b) => rank(a) - rank(b));
            }
            for (const file of files) {
              if (isYouTube && file.split(".")[1] !== track.tag) continue;
              const tr = parseSubtitleFileToTranscript(path.join(subtitleDir, file), fallbackDuration);
              if (tr) {
                report?.(`Loaded ${track.automatic ? "automatic" : "manual"} caption track ${track.tag} (${tr.caption_format})`, "info");
                return { ...tr, shareable: !(strat.useCookies && hasCookies) };
              }
            }
            const message = `Caption download failed (${track.tag}): ${failure || "no readable subtitle file"}`;
            if (report) report(message, "warn");
            else log.warn("captions", message);
          }
          return null;
        });
        if (transcript) return transcript;
      } catch (err) {
        if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
        const message = `Caption lookup failed: ${captionFailure(err)}`;
        if (report) report(message, "warn");
        else log.warn("captions", message);
      }
    }
    return null;
  } finally {
    fs.rmSync(subtitleDir, { recursive: true, force: true });
  }
}

export async function importYouTubeCaptions(
  captions: { url: string; dir: string; userId?: number },
  duration: number,
  job: Job,
  video?: Video,
  workerSignal?: AbortSignal
): Promise<Transcript | null> {
  setJob(job, 48, "fetching YouTube captions");
  appendLog(video, job, "transcribe", "Checking YouTube captions first...", "info");
  const language = video?.options.caption_language || video?.audio_language;
  const report = (message: string, level: "info" | "warn") => appendLog(video, job, "transcribe", message, level);
  const downloaded = await downloadSubsWithYtDlp(captions.url, captions.dir, duration, captions.userId, workerSignal,
    language === "und" ? undefined : language, report);
  if (downloaded || !language || language === "und") return downloaded;
  return fetchYouTubeTranscript(captions.url, captions.userId, workerSignal, language, report);
}

export async function localizeCaptions(video: Video, transcript: Transcript, warning: string | null = null) {
  const target = video.options.caption_language;
  if (!target || !transcript.segments.length || matchesCaptionLanguage(transcript.language, target)) return { transcript, warning };
  let notice = pendingCaptionWarning;
  if (!video.options.caption_translation_mcp && !video.options.save_as_draft) {
    const config = resolveAiConfig(video.user_id);
    notice = "No AI provider is configured. The original subtitles were kept.";
    if (config) {
      try {
        const texts: string[] = [];
        for (let i = 0; i < transcript.segments.length; i += 32) {
          const batch = transcript.segments.slice(i, i + 32).map(s => s.text);
          texts.push(...await translateCaptionBatch(config, target, batch));
        }
        return { transcript: translatedTranscript(transcript, target, texts), warning };
      } catch {
        notice = "The translation API failed. The original subtitles were kept.";
      }
    }
  }
  return { transcript, warning: [warning, notice].filter(Boolean).join(" · ") };
}

function buildWhisperInitialPrompt(video?: Video): string {
  if (!video) return "";
  const genericTitles = [/^https?:\/\//i, /^[a-z0-9.-]+\.[a-z]{2,}\//i];
  const rawTitle = String(video.title || "").trim();
  const title = rawTitle && !genericTitles.some((re) => re.test(rawTitle)) ? rawTitle : "";
  const rawAuthor = String(video.author || "").trim();
  const genericAuthors = ["imported from url", "importado por link", "local file", "arquivo local", "link externo", "external link"];
  const author = rawAuthor && !genericAuthors.includes(rawAuthor.toLowerCase()) ? rawAuthor : "";
  return [title, author].filter(Boolean).join(" — ").slice(0, 220);
}

/**
 * Transcribes audio locally with faster-whisper. Never fabricates text:
 * if it fails, returns the reason for display.
 */
export async function runWhisper(
  mediaPath: string,
  duration: number,
  job: Job,
  language?: string,
  video?: Video,
  progressRange: [number, number] = [52, 84],
  workerSignal?: AbortSignal
): Promise<{ transcript: Transcript | null; error: string | null; skipped: boolean }> {
  if (workerSignal?.aborted || isShuttingDown()) {
    throw new ShutdownInterruptedError();
  }
  if (video && db.videos.get(video.id)?.options.skip_transcription) {
    return { transcript: null, error: null, skipped: true };
  }
  const whisperAvailable = await hasWhisper();
  if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
  if (!whisperAvailable) {
    const msg = "faster-whisper is not installed on the server";
    appendLog(video, job, "transcribe", msg, "warn");
    return { transcript: null, error: msg, skipped: false };
  }
  const controller = new AbortController();
  const entry = { controller, skipped: false };
  const onWorkerAbort = () => controller.abort();
  workerSignal?.addEventListener("abort", onWorkerAbort, { once: true });
  if (video?.id) {
    const prev = activeTranscriptions.get(video.id);
    if (prev) prev.controller.abort();
    activeTranscriptions.set(video.id, entry);
  }
  const [rangeStart, rangeEnd] = progressRange;
  let lastEmitMs = 0;
  let queuedLogged = false;
  syncConcurrencyFromSettings();
  try {
    const transcript = await transcribeWithWhisper(mediaPath, duration, {
      queueId: video?.id || job.id,
      language,
      initialPrompt: buildWhisperInitialPrompt(video),
      signal: controller.signal,
      onQueueChange: (position, totalWaiting) => {
        if (entry.skipped || workerSignal?.aborted || isShuttingDown()) return;
        if (video) {
          video.status = "queued";
          video.resume_stage = "transcribing";
          db.videos.update(video);
        }
        job.status = "queued";
        setJob(
          job,
          Math.max(job.progress || 50, 50),
          position > 0
            ? `queued for transcription (position ${position} of ${totalWaiting})`
            : "queued for transcription"
        );
        if (!queuedLogged) {
          queuedLogged = true;
          appendLog(
            video,
            job,
            "transcribe",
            `Waiting in transcription queue (position ${position} of ${totalWaiting})`,
            "info"
          );
        }
      },
      onStage: (stage) => {
        if (entry.skipped || workerSignal?.aborted || isShuttingDown()) return;
        if (video && video.status !== "transcribing") {
          video.status = "transcribing";
          video.resume_stage = "transcribing";
          db.videos.update(video);
        }
        if (job.status !== "running") {
          job.status = "running";
        }
        if (stage === "extracting-audio") {
          jobTranscriptionTelemetry.set(job.id, {
            startedAt: now(),
            audioFrac: 0,
            duration: Math.max(10, duration || 60),
            phase: "extracting",
          });
          setJob(job, Math.max(15, rangeStart - 2), "extracting audio");
        } else {
          jobTranscriptionTelemetry.set(job.id, {
            startedAt: now(),
            audioFrac: 0,
            duration: Math.max(10, duration || 60),
            phase: "transcribing",
          });
          setJob(job, rangeStart, "transcribing audio (Whisper)");
        }
      },
      onProgress: (pct, _audioSec, totalSec) => {
        if (entry.skipped || workerSignal?.aborted || isShuttingDown()) return;
        const prev = jobTranscriptionTelemetry.get(job.id);
        const startedAt = prev?.phase === "transcribing" ? prev.startedAt : now();
        const audioFrac = Math.min(0.995, Math.max(0.01, pct / 100));
        jobTranscriptionTelemetry.set(job.id, {
          startedAt,
          audioFrac,
          duration: totalSec || duration || 60,
          phase: "transcribing",
        });
        const mapped = Math.round(rangeStart + (pct / 100) * Math.max(1, rangeEnd - rangeStart));
        const msNow = Date.now();
        if (mapped > job.progress || msNow - lastEmitMs >= 1500) {
          lastEmitMs = msNow;
          setJob(job, Math.max(job.progress, mapped), `transcribing audio (${Math.round(pct)}%)`);
        }
      },
      onLog: (msg, level) => {
        appendLog(video, job, "transcribe", msg, level || "info");
      },
    });
    return { transcript, error: null, skipped: false };
  } catch (err) {
    if (workerSignal?.aborted || isShuttingDown()) {
      throw new ShutdownInterruptedError();
    }
    if (entry.skipped || isTranscriptionSkippedError(err) || (video && db.videos.get(video.id)?.options.skip_transcription)) {
      appendLog(video, job, "transcribe", "Whisper transcription cancelled (skipped by user)", "info");
      return { transcript: null, error: null, skipped: true };
    }
    log.error("whisper", `failed to transcribe ${path.basename(mediaPath)}`, err);
    const errMsg = err instanceof Error ? err.message : String(err);
    appendLog(video, job, "transcribe", `faster-whisper failed: ${errMsg}`, "warn");
    return { transcript: null, error: errMsg, skipped: false };
  } finally {
    workerSignal?.removeEventListener("abort", onWorkerAbort);
    jobTranscriptionTelemetry.delete(job.id);
    if (video?.id && activeTranscriptions.get(video.id) === entry) {
      activeTranscriptions.delete(video.id);
    }
  }
}

/**
 * For YouTube URLs, tries YouTube captions first (faster and avoids CPU transcription).
 * Falls back to local Whisper transcription when no YouTube captions are available
 * (or for non-YouTube sources / local uploads).
 */
export async function transcribeMedia(
  mediaPath: string,
  duration: number,
  job: Job,
  captions?: { url: string; dir: string; userId?: number },
  video?: Video,
  workerSignal?: AbortSignal
): Promise<{ transcript: Transcript; warning: string | null }> {
  if (workerSignal?.aborted || isShuttingDown()) {
    throw new ShutdownInterruptedError();
  }
  if (video && db.videos.get(video.id)?.options.skip_transcription) {
    appendLog(video, job, "transcribe", "Skipping transcription as requested", "info");
    return { transcript: { language: "und", duration, source: "none", segments: [] }, warning: null };
  }

  const isYouTube = Boolean(captions && extractYouTubeId(captions.url));
  const forceWhisper = video?.options.force_whisper === true;
  if (forceWhisper) appendLog(video, job, "transcribe", "Using local Whisper as requested", "info");
  if (captions && isYouTube && !forceWhisper) {
    const yt = await importYouTubeCaptions(captions, duration, job, video, workerSignal);
    if (workerSignal?.aborted || isShuttingDown()) {
      throw new ShutdownInterruptedError();
    }
    if (video && db.videos.get(video.id)?.options.skip_transcription) {
      appendLog(video, job, "transcribe", "Skipping transcription as requested", "info");
      return { transcript: { language: "und", duration, source: "none", segments: [] }, warning: null };
    }
    if (yt && yt.segments.length > 0) {
      appendLog(
        video,
        job,
        "transcribe",
        `YouTube captions loaded: ${yt.segments.length} segments (lang=${yt.language}) — skipping Whisper`,
        "info"
      );
      setJob(job, video?.options?.save_as_draft ? 94 : 84, "YouTube captions loaded");
      return video ? localizeCaptions(video, yt) : { transcript: yt, warning: null };
    }
    appendLog(video, job, "transcribe", "Falling back to local Whisper for the downloaded audio", "info");
  }

  if (!forceWhisper && !isYouTube && video?.options.caption_language) {
    const embedded = await embeddedCaptions(mediaPath, video.options.caption_language, duration, workerSignal);
    if (embedded) return localizeCaptions(video, { ...embedded, shareable: true });
  }
  const range: [number, number] = video?.options?.save_as_draft ? [52, 96] : [52, 84];
  const language = isYouTube ? video?.audio_language?.split("-")[0] : undefined;
  const w = await runWhisper(mediaPath, duration, job, language === "und" ? undefined : language, video, range, workerSignal);
  if (w.skipped || (video && db.videos.get(video.id)?.options.skip_transcription)) {
    return { transcript: { language: "und", duration, source: "none", segments: [] }, warning: null };
  }
  if (w.transcript) {
    const transcript = { ...w.transcript, shareable: true };
    return video ? localizeCaptions(video, transcript) : { transcript, warning: null };
  }

  if (workerSignal?.aborted || isShuttingDown()) {
    throw new ShutdownInterruptedError();
  }
  const warning = `local transcription failed: ${w.error}`;
  if (captions && !isYouTube && !forceWhisper) {
    setJob(job, 70, "fetching captions");
    appendLog(video, job, "transcribe", "Trying subtitle download fallback...", "warn");
    const subs = await downloadSubsWithYtDlp(captions.url, captions.dir, duration, captions.userId, workerSignal);
    if (workerSignal?.aborted || isShuttingDown()) {
      throw new ShutdownInterruptedError();
    }
    if (subs && subs.segments.length > 0) {
      appendLog(
        video,
        job,
        "transcribe",
        `Captions loaded: ${subs.segments.length} segments (lang=${subs.language})`,
        "info"
      );
      return video ? localizeCaptions(video, subs, warning) : { transcript: subs, warning };
    }
  }
  return { transcript: { language: "und", duration, source: "none", segments: [] }, warning };
}

export function skipTranscription(videoId: string, userId: number): { skipped: boolean; status: string } {
  const video = db.videos.get(videoId);
  if (!video || video.user_id !== userId) throw new Error("video not found");
  return transaction(() => {
    video.options = { ...(video.options || {}), skip_transcription: true, force_whisper: false };
    const active = activeTranscriptions.get(videoId);
    const job = findEntityJob("analyze", videoId, true);
    if (active) onCommit(() => {
      active.skipped = true;
      active.controller.abort();
    });
    emitStateChange(`video:${videoId}`, ...(job ? [`job:${job.id}`] : []));
    if (job) {
      setJob(job, Math.max(job.progress || 50, 78), "skipping transcription...");
    }
    appendLog(video, job, "transcribe", "Transcription skipped by user", "info");
    return { skipped: true, status: video.status };
  });
}
