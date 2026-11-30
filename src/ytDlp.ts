import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { mediaFormatSelector } from "./captionLanguage.js";
import { checkPotProvider, getMediaCookies, withMediaCookieFile } from "./cookies.js";
import { log } from "./log.js";
import { cleanupPartialVideoFiles, isValidLocalMedia } from "./mediaFiles.js";
import { assertVideoSourceUrl, fetchMediaUrl, getMediaProxyUrl, isPlatformVideoUrl, ytDlpEnv } from "./mediaNetwork.js";
import {
  ShutdownInterruptedError,
  combineAbortSignals,
  isShutdownError,
  isShuttingDown,
  type DownloadProgress,
} from "./runtimeState.js";

const execFileAsync = promisify(execFile);

export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

export const DIRECT_VIDEO_FILE_RE = /\.(mp4|mov|webm|mkv|m4v)$/i;

const NON_VIDEO_EXT_RE =
  /\.(?:jpe?g|png|gif|webp|svg|ico|bmp|pdf|zip|rar|7z|tar|gz|txt|csv|json|xml|css|js|mjs|woff2?|ttf|eot|exe|dmg|apk|ipa)$/i;

const NON_MEDIA_PORTAL_ROOTS_RE = /^(?:www\.|m\.)?(?:github\.com|google\.[a-z.]+|bing\.com|duckduckgo\.com|yahoo\.com)$/i;

const SEARCH_ENGINE_HOSTS_RE = /^(?:www\.)?(?:google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.com)$/i;

export const DOWNLOAD_SIZE_RE = /File is larger than max-filesize/i;
const DOWNLOAD_TIMEOUT_MESSAGE = "The download exceeded the server time limit.";

let ytDlpAvailableCache: boolean | null = null;

export class UnsupportedVideoUrlError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedVideoUrlError";
  }
}

export class DownloadMediaError extends Error {
  detail: string;
  constructor(summary: string, detail: string) {
    super(summary);
    this.name = "DownloadMediaError";
    this.detail = detail;
  }
}

export function assertValidVideoCandidateUrl(rawUrl: string): URL {
  const parsed = assertVideoSourceUrl(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (NON_VIDEO_EXT_RE.test(parsed.pathname)) {
    throw new UnsupportedVideoUrlError("Unsupported URL or no video found at this link.");
  }
  if (SEARCH_ENGINE_HOSTS_RE.test(host)) {
    throw new UnsupportedVideoUrlError("Unsupported URL or no video found at this link.");
  }
  if (
    parsed.pathname === "/" &&
    !parsed.search &&
    !parsed.hash &&
    (isPlatformVideoUrl(parsed) || NON_MEDIA_PORTAL_ROOTS_RE.test(host))
  ) {
    throw new UnsupportedVideoUrlError("Paste the direct link to a video, livestream, or media file.");
  }
  return parsed;
}

export function isYouTubeHost(hostname: string): boolean {
  return /(?:^|\.)(?:youtube\.com|youtu\.be)\.?$/i.test(hostname);
}

export async function hasYtDlp(): Promise<boolean> {
  if (ytDlpAvailableCache !== null) return ytDlpAvailableCache;
  try {
    await execFileAsync("yt-dlp", ["--version"], { timeout: 3000 });
    ytDlpAvailableCache = true;
  } catch {
    ytDlpAvailableCache = false;
    log.error("yt-dlp", "yt-dlp not found in PATH: URL downloads (YouTube, etc.) will fail");
  }
  return ytDlpAvailableCache;
}

export function ytDlpVideoUrl(url: string): string {
  const parsed = new URL(url);
  if (/(?:^|\.)ixigua\.com\.?$/i.test(parsed.hostname) && /^\/(?:video\/)?\d+$/.test(parsed.pathname)) {
    // The Xigua extractor expects a separator after the video ID.
    parsed.pathname += "/";
    return parsed.href;
  }
  return url;
}

export async function withYtDlpArgs<T>(
  cookies: string | undefined,
  opts: {
    quiet?: boolean;
    extractorArgs?: string;
    potUrl?: string;
    ipv4?: boolean;
    verbose?: boolean;
    impersonate?: string;
  },
  run: (args: string[]) => Promise<T>
): Promise<T> {
  const args = [
    "--ignore-config",
    "--proxy", await getMediaProxyUrl(),
    "--downloader", "native",
    "--downloader-args", "ffmpeg_i:-protocol_whitelist pipe",
    "--postprocessor-args", "ffmpeg_i:-protocol_whitelist file,pipe",
    "--no-playlist",
    "--js-runtimes",
    "node",
    "--remote-components",
    "ejs:github",
  ];
  if (opts.quiet) args.push("--no-warnings");
  if (opts.verbose && !opts.quiet) args.push("-v");
  if (opts.ipv4) args.push("-4");
  if (opts.impersonate) {
    args.push("--impersonate", opts.impersonate);
  }
  if (opts.potUrl) {
    args.push("--extractor-args", `youtubepot-bgutilhttp:base_url=${opts.potUrl}`);
  }
  if (opts.extractorArgs) args.push("--extractor-args", opts.extractorArgs);
  return withMediaCookieFile(cookies, (file) => {
    if (file) args.push("--cookies", file);
    return run(args);
  });
}

export function translateDownloadError(raw: string, isYouTube = true): string {
  const txt = String(raw || "").replace(/\s+/g, " ").trim();
  if (!txt) return "Could not download video: unknown error.";
  if (/^yt-dlp timed out after \d+s$/i.test(txt)) return DOWNLOAD_TIMEOUT_MESSAGE;
  if (/No space left on device|Disk quota exceeded/i.test(txt)) {
    return "The server ran out of space while downloading the video.";
  }
  if (/Private video|This video is private/i.test(txt)) {
    return "Private video — cannot download without authorized access.";
  }
  if (/members-only|Join this channel/i.test(txt)) {
    return "Members-only video — configure cookies.txt from an account with access.";
  }
  if (!isYouTube && /\[(Douyin|Ixigua)\].*cookies.*needed/i.test(txt)) {
    return "This video source needs fresh cookies. Upload a Netscape cookies.txt file in Settings > Cookies.";
  }
  if (/Sign in to confirm your age|age-restricted|confirm your age/i.test(txt)) {
    return "Age-restricted video — configure cookies.txt in Settings > Cookies.";
  }
  if (/Sign in to confirm|not a bot|Use --cookies/i.test(txt)) {
    return "YouTube required sign-in/anti-bot verification — configure or update your cookies.txt in Settings.";
  }
  if (/not available in your country|unavailable in your country|geo-restricted|blocked it in your country/i.test(txt)) {
    return "Video is blocked in the server region.";
  }
  if (/is offline|not currently live|currently offline|not live/i.test(txt)) {
    return "This channel or livestream is currently offline.";
  }
  if (/HTTP (?:Error )?404|404:? Not Found/i.test(txt)) {
    return "Video not found (HTTP 404). Check that the URL is valid.";
  }
  if (/Video unavailable|This video is unavailable|has been removed|terminated/i.test(txt)) {
    return "Video is unavailable or was removed on the source platform.";
  }
  if (/HTTP (?:Error )?403|Forbidden/i.test(txt)) {
    return isYouTube
      ? "Access denied while downloading video (HTTP 403) — try updating your cookies.txt."
      : "The source denied access to the video (HTTP 403).";
  }
  if (/HTTP Error 429|Too Many Requests/i.test(txt)) {
    return "Rate limit exceeded on source platform (HTTP 429); try again shortly.";
  }
  if (/Unsupported URL|No video formats found|Unable to extract/i.test(txt)) {
    return "Unsupported URL or no video found at this link.";
  }
  if (DOWNLOAD_SIZE_RE.test(txt)) {
    return "Video exceeds the maximum download file size allowed on the server.";
  }
  return `Could not download video: ${txt.slice(0, 240)}`;
}

export function ytDlpDownloadReason(stdout: string, stderr: string): string | undefined {
  const lines = (stdout + "\n" + stderr).split(/[\r\n]+/).reverse().map((line) => line.trim());
  return lines.find((line) => /^\[download\]/i.test(line) && DOWNLOAD_SIZE_RE.test(line))
    || lines.find((line) => /^ERROR:/i.test(line))
    || lines.find((line) => /^WARNING:/i.test(line));
}

interface YtDlpDownloadResult {
  stdout: string;
  stderr: string;
  failure?: string;
}

function runYtDlpWithProgress(
  args: string[],
  timeoutMs: number,
  workerSignal?: AbortSignal,
  onProgress?: DownloadProgress
): Promise<YtDlpDownloadResult> {
  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== "win32";
    const child = spawn("yt-dlp", args, {
      env: ytDlpEnv(),
      detached: useProcessGroup,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const carry = { out: "", err: "" };
    let destination: string | undefined;
    let selectedFormats: string[] = [];
    let currentFormat: string | undefined;
    let streamIndex = 0;
    let streamCount = 1;
    let structuredProgress = false;
    let downloadFinished = false;
    let postprocessing = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    let spawnError: string | undefined;

    const signalChild = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      if (useProcessGroup) {
        try {
          process.kill(-child.pid, signal);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal);
        }
      } else {
        child.kill(signal);
      }
    };

    const stopChild = () => {
      if (killTimer) return;
      signalChild("SIGTERM");
      killTimer = setTimeout(() => signalChild("SIGKILL"), 2000).unref();
    };
    if (workerSignal?.aborted || isShuttingDown()) stopChild();
    workerSignal?.addEventListener("abort", stopChild, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutMs);

    const reportRawProgress = (rawPct: number, etaSec?: number) => {
      if (!onProgress || postprocessing || !Number.isFinite(rawPct)) return;
      const fraction = Math.min(100, Math.max(0, rawPct)) / 100;
      // Reserve the end of the download phase for merging and other postprocessing.
      const overall = streamCount === 1 ? 98 * fraction
        : streamIndex === 0 ? 88 * fraction
        : 88 + 10 * (streamIndex - 1 + fraction) / (streamCount - 1);
      onProgress(Math.min(98, overall), etaSec, streamIndex > 0 ? "downloading another media stream" : undefined);
    };

    const processLine = (line: string) => {
      if (line.startsWith("CUTSO_FORMATS=")) {
        selectedFormats = line.slice("CUTSO_FORMATS=".length).trim().split("+");
        streamCount = selectedFormats.length;
        return;
      }
      const tpl = line.match(/^CUTSO_DL:(.*):(downloading|finished):([^:]+):([^:]+):([^:]+):([^:]+)$/);
      if (tpl) {
        structuredProgress = true;
        const [, formatId, status, percent, fragmentIndex, fragmentCount, eta] = tpl;
        if (formatId !== currentFormat) {
          const index = selectedFormats.indexOf(formatId);
          // Some downloaders handle combined formats in a single transfer.
          if (formatId === selectedFormats.join("+")) {
            streamIndex = 0;
            streamCount = 1;
          } else {
            streamIndex = index >= 0 ? index : currentFormat === undefined ? 0 : streamIndex + 1;
            streamCount = Math.max(streamCount, streamIndex + 1);
          }
          currentFormat = formatId;
        }
        const finished = status === "finished";
        const count = Number(fragmentCount);
        const rawPct = finished ? 100 : count > 0
          // HLS initialization fragments can report 100% before the media begins.
          ? Number(fragmentIndex) / count * 100
          : Number(percent);
        const etaSec = Number(eta);
        downloadFinished = finished && streamIndex === streamCount - 1;
        reportRawProgress(finished ? rawPct : Math.min(99, rawPct), Number.isFinite(etaSec) && etaSec > 0 ? etaSec : undefined);
        return;
      }
      const postprocessor = line.match(/^CUTSO_POSTPROCESS:([^:]+):(?:started|processing|finished)$/)?.[1];
      if ((postprocessor && (downloadFinished || /^(Merger|MoveFiles|Fixup)/.test(postprocessor))) ||
          /^\[Merger\]|Merging formats into/i.test(line)) {
        if (!postprocessing) {
          postprocessing = true;
          onProgress?.(99, undefined, "finalizing download");
        }
        return;
      }
      if (structuredProgress) return;
      const output = line.match(/^\[download\] Destination: (.+)$/)?.[1];
      if (output) {
        if (destination && output !== destination) {
          streamIndex++;
          streamCount = Math.max(streamCount, streamIndex + 1);
          reportRawProgress(0);
        }
        destination = output;
        return;
      }
      const fragMatch = line.match(/\[download\].*?frag\s+(\d+)\/(\d+)/i);
      if (fragMatch) {
        const cur = Number(fragMatch[1]);
        const tot = Number(fragMatch[2]);
        if (tot > 0) reportRawProgress((cur / tot) * 100);
        return;
      }
      const dlMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%(?:.*?ETA\s+(?:(\d+):)?(\d+):(\d+))?/);
      if (dlMatch) {
        const pct = parseFloat(dlMatch[1]);
        let etaSec: number | undefined;
        if (dlMatch[3] && dlMatch[4]) {
          etaSec = Number(dlMatch[2] || 0) * 3600 + Number(dlMatch[3]) * 60 + Number(dlMatch[4]);
        }
        reportRawProgress(pct, etaSec);
        return;
      }
    };

    const feedChunk = (chunk: Buffer, target: "out" | "err") => {
      const str = chunk.toString("utf8");
      if (target === "out") {
        stdout = (stdout + str).slice(-65_536);
      } else {
        stderr = (stderr + str).slice(-65_536);
      }
      const combined = carry[target] + str;
      const lines = combined.split(/[\r\n]+/);
      carry[target] = lines.pop() || "";
      for (const l of lines) {
        if (l) processLine(l);
      }
    };

    child.stdout?.on("data", (c: Buffer) => feedChunk(c, "out"));
    child.stderr?.on("data", (c: Buffer) => feedChunk(c, "err"));

    child.on("error", (err) => {
      spawnError = err.message;
    });

    child.on("close", (code, sig) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      workerSignal?.removeEventListener("abort", stopChild);
      if (workerSignal?.aborted || isShuttingDown()) {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        reject(abortErr);
        return;
      }
      if (carry.out) processLine(carry.out);
      if (carry.err) processLine(carry.err);
      if (timedOut) {
        resolve({ stdout: "", stderr: "", failure: `yt-dlp timed out after ${Math.round(timeoutMs / 1000)}s` });
        return;
      }
      const failure = spawnError || (code === 0 ? undefined : `yt-dlp exited with status ${code ?? sig ?? "unknown"}`);
      resolve({ stdout, stderr, failure });
    });
  });
}

export async function tryDownloadDirectMedia(
  url: string,
  destPath: string,
  workerSignal?: AbortSignal,
  onProgress?: (pct: number, etaSec?: number) => void
): Promise<boolean> {
  if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
  const partPath = `${destPath}.part`;
  let outStream: fs.WriteStream | null = null;
  try {
    const parsed = assertVideoSourceUrl(url);
    if (isPlatformVideoUrl(parsed) && !DIRECT_VIDEO_FILE_RE.test(parsed.pathname)) return false;
    const headCombo = combineAbortSignals(AbortSignal.timeout(5000), workerSignal);
    const head = await fetchMediaUrl(url, {
      method: "HEAD",
      headers: { "User-Agent": BROWSER_UA },
      signal: headCombo.signal,
    })
      .catch(() => null)
      .finally(() => headCombo.cleanup());
    if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
    const ct = (head?.headers.get("content-type") || "").toLowerCase();
    const isMediaUrl =
      ct.startsWith("video/") || DIRECT_VIDEO_FILE_RE.test(parsed.pathname);
    if (!isMediaUrl) return false;

    const dlCombo = combineAbortSignals(AbortSignal.timeout(120_000), workerSignal);
    const res = await fetchMediaUrl(url, {
      headers: { "User-Agent": BROWSER_UA },
      signal: dlCombo.signal,
    });
    try {
      if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        return false;
      }
      const len = Number(res.headers.get("content-length") || 0);
      const maxBytes = 200 * 1024 * 1024;
      if (len > maxBytes) {
        await res.body.cancel();
        return false;
      }

      outStream = fs.createWriteStream(partPath);
      const reader = res.body.getReader();
      let received = 0;
      const startedMs = Date.now();
      while (true) {
        if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        received += value.byteLength;
        if (received > maxBytes) {
          await reader.cancel().catch(() => {});
          return false;
        }
        await new Promise<void>((resolve, reject) => {
          outStream!.write(value, (err) => (err ? reject(err) : resolve()));
        });
        if (len > 0 && onProgress) {
          const pct = Math.min(99, (received / len) * 100);
          const elapsedSec = Math.max(0.5, (Date.now() - startedMs) / 1000);
          const etaSec = pct >= 2 ? Math.round((elapsedSec * (100 - pct)) / pct) : undefined;
          onProgress(pct, etaSec);
        }
      }
      await new Promise<void>((resolve, reject) => {
        outStream!.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
      outStream = null;
      if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
      if (!(await isValidLocalMedia(partPath))) return false;
      fs.renameSync(partPath, destPath);
      onProgress?.(100, 0);
      return true;
    } finally {
      dlCombo.cleanup();
    }
  } catch (err) {
    if (isShutdownError(err) || workerSignal?.aborted || isShuttingDown()) {
      throw new ShutdownInterruptedError();
    }
    return false;
  } finally {
    outStream?.destroy();
    fs.rmSync(partPath, { force: true });
  }
}

export async function downloadMediaWithYtDlp(
  url: string,
  destPath: string,
  userId?: number,
  onLog?: (text: string, level?: "info" | "warn") => void,
  workerSignal?: AbortSignal,
  onProgress?: DownloadProgress,
  language?: string
): Promise<{ ok: boolean; audioLanguage?: string; anonymous?: boolean; error?: string; errorDetail?: string }> {
  if (workerSignal?.aborted || isShuttingDown()) {
    throw new ShutdownInterruptedError();
  }
  if (!(await hasYtDlp())) {
    return {
      ok: false,
      error: "yt-dlp is not installed on the server",
      errorDetail: "yt-dlp binary not found in PATH",
    };
  }
  const { hostname } = assertValidVideoCandidateUrl(url);
  const isYouTube = isYouTubeHost(hostname);
  const isTwitchOrKick = /(?:^|\.)(?:twitch\.tv|kick\.com)\.?$/i.test(hostname);

  const formatSelector = mediaFormatSelector(isYouTube, language);
  const maxFileSize = process.env.CUTSO_MAX_DOWNLOAD_SIZE || "1500M";
  const configuredTimeout = Number(process.env.CUTSO_DOWNLOAD_TIMEOUT);
  const timeoutSec = Number.isInteger(configuredTimeout) && configuredTimeout > 0 && configuredTimeout <= 2_147_483
    ? configuredTimeout
    : isTwitchOrKick ? 3600 : 600;
  const pot = isYouTube ? await checkPotProvider() : undefined;
  const potUrl = pot?.available ? pot.url : undefined;
  const cookies = getMediaCookies(hostname, userId);
  const hasCookies = Boolean(cookies);

  const strategies: Array<{
    useCookies: boolean;
    extractorArgs?: string;
    potUrl?: string;
    ipv4?: boolean;
    impersonate?: string;
    label: string;
  }> = potUrl
    ? [{ useCookies: false, potUrl, label: "pot-token" }]
    : [{ useCookies: !isYouTube && hasCookies, label: "default" }];

  if (isYouTube && !potUrl && hasCookies) {
    strategies.push({ useCookies: true, label: "cookies-fallback" });
  }
  if (isYouTube) {
    if (potUrl) {
      strategies.push({
        useCookies: false,
        potUrl,
        ipv4: true,
        extractorArgs: "youtube:player_client=mweb,tv_simply,web_safari",
        label: "pot-mweb-ipv4",
      });
    }
    if (potUrl && hasCookies) {
      strategies.push({ useCookies: true, potUrl, ipv4: true, label: "cookies-fallback" });
    }
    if (hasCookies) {
      strategies.push({
        useCookies: true,
        potUrl,
        ipv4: true,
        extractorArgs: "youtube:player_client=mweb,tv,web_safari,web",
        label: "youtube-cookies-fallback",
      });
    }
    strategies.push({
      useCookies: false,
      potUrl,
      ipv4: true,
      extractorArgs: "youtube:player_client=android_vr,tv_simply,web",
      label: "youtube-android_vr-fallback",
    });
  } else {
    strategies.push({ useCookies: hasCookies, impersonate: "chrome", label: "impersonate-chrome" });
  }

  let lastReason = "unknown error";
  for (let i = 0; i < strategies.length; i++) {
    if (workerSignal?.aborted || isShuttingDown()) {
      cleanupPartialVideoFiles(path.dirname(destPath));
      throw new ShutdownInterruptedError();
    }
    const strat = strategies[i];
    const usingCookies = strat.useCookies && hasCookies;
    onLog?.(
      `yt-dlp: starting download (${strat.label}, <=1080p, max ${maxFileSize}, timeout=${timeoutSec}s, pot=${strat.potUrl ? "yes" : "no"}, cookies=${usingCookies ? "yes" : "no"}${strat.ipv4 ? ", ipv4" : ""})`
    );
    try {
      fs.rmSync(destPath, { force: true });
      cleanupPartialVideoFiles(path.dirname(destPath));
      const result = await withYtDlpArgs(usingCookies ? cookies : undefined, {
        extractorArgs: strat.extractorArgs, potUrl: strat.potUrl, ipv4: strat.ipv4,
        impersonate: strat.impersonate, verbose: Boolean(strat.potUrl),
      }, (baseArgs) => runYtDlpWithProgress(
        [
          "-f",
          formatSelector,
          "--no-simulate",
          "--print",
          "before_dl:CUTSO_FORMATS=%(format_id)s",
          ...(isYouTube ? ["--print", "after_move:CUTSO_AUDIO=%(requested_formats.-1.language,language|und)s"] : []),
          "--merge-output-format",
          "mp4",
          "--max-filesize",
          maxFileSize,
          "--newline",
          "--progress",
          "--progress-template",
          "download:CUTSO_DL:%(info.format_id)s:%(progress.status)s:%(progress._percent|0)s:%(progress.fragment_index|0)s:%(progress.fragment_count|0)s:%(progress.eta|0)s",
          "--progress-template",
          "postprocess:CUTSO_POSTPROCESS:%(progress.postprocessor)s:%(progress.status)s",
          ...baseArgs,
          "-o",
          destPath,
          "--",
          ytDlpVideoUrl(url),
        ],
        timeoutSec * 1000,
        workerSignal,
        onProgress
      ));
      if (!result.failure && fs.existsSync(destPath) && fs.statSync(destPath).size > 1024) {
        const sizeMb = (fs.statSync(destPath).size / 1_048_576).toFixed(1);
        onLog?.(`yt-dlp: downloaded ${sizeMb} MB (${strat.label})`);
        const audioLanguage = result.stdout.match(/^CUTSO_AUDIO=([a-z]{2,3}(?:-[a-z0-9]{2,8})*)$/im)?.[1];
        return { ok: true, anonymous: !usingCookies, audioLanguage };
      }
      if (strat.potUrl) {
        const potDebug = result.stderr
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => /\[pot[:\]]|PO Token Providers:|bgutil/i.test(l))
          .slice(0, 4)
          .join(" | ");
        if (potDebug) onLog?.(`yt-dlp (${strat.label}) [pot]: ${potDebug}`, "info");
      }
      lastReason = ytDlpDownloadReason(result.stdout, result.stderr)
        || result.failure
        || "Finished without producing an output file";
    } catch (err) {
      if (workerSignal?.aborted || isShuttingDown() || (err instanceof Error && err.name === "AbortError")) {
        fs.rmSync(destPath, { force: true });
        cleanupPartialVideoFiles(path.dirname(destPath));
        throw new ShutdownInterruptedError();
      }
      lastReason = err instanceof Error ? err.message : String(err);
    }

    log.warn("download", `yt-dlp (${strat.label}) failed for ${url}`, lastReason.slice(0, 800));
    onLog?.(`yt-dlp (${strat.label}) failed: ${lastReason.slice(0, 800)}`, "warn");
    const nextStrategy = strategies[i + 1];
    const shouldRetry =
      /Requested format is not available|HTTP (?:Error )?403|Forbidden|Cloudflare|impersonat|Sign in to confirm|not a bot|player response|age[- ]restricted|confirm your age|members[- ]only|login required|authentication required|private video/i.test(lastReason);
    if (!nextStrategy || !shouldRetry) break;
    onLog?.(`yt-dlp: retrying with ${nextStrategy.label}...`);
  }

  cleanupPartialVideoFiles(path.dirname(destPath));
  return {
    ok: false,
    error: translateDownloadError(lastReason, isYouTube),
    errorDetail: lastReason.slice(0, 800),
  };
}
