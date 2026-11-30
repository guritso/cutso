import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { promisify } from "node:util";
import { getSecret } from "./auth.js";
import { checkPotProvider, getMediaCookies, getYouTubeCookieHeader } from "./cookies.js";
import { lastLine, log } from "./log.js";
import { assertVideoSourceUrl, fetchMediaUrl, ytDlpEnv } from "./mediaNetwork.js";
import { assertSafeExternalUrl, extractYouTubeId } from "./net.js";
import { ShutdownInterruptedError, combineAbortSignals, isShuttingDown } from "./runtimeState.js";
import {
  BROWSER_UA,
  DIRECT_VIDEO_FILE_RE,
  UnsupportedVideoUrlError,
  assertValidVideoCandidateUrl,
  hasYtDlp,
  isYouTubeHost,
  translateDownloadError,
  withYtDlpArgs,
  ytDlpVideoUrl,
} from "./ytDlp.js";

const execFileAsync = promisify(execFile);

export interface MediaProbe {
  title: string;
  author: string;
  duration: number;
  duration_detected: boolean;
  resolution: string | null;
  thumbnail_url: string | null;
  thumbnail_proxy_url?: string | null;
  is_live?: boolean;
}

interface YtDlpProbeResult {
  probe: MediaProbe | null;
  error?: string;
  notSupported?: boolean;
}

export const verifiedProbeCache = new Map<string, { probe: MediaProbe; expiresAt: number }>();

function parseIsoDuration(iso: string): number {
  const m = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  if (!m) return 0;
  const h = Number(m[1] || 0);
  const min = Number(m[2] || 0);
  const s = Number(m[3] || 0);
  return Math.round(h * 3600 + min * 60 + s);
}

export function extractDurationFromWatchHtml(html: string): number {
  const lenQuoted = html.match(/"lengthSeconds"\s*:\s*"(\d+)"/);
  if (lenQuoted && Number(lenQuoted[1]) > 0) return Number(lenQuoted[1]);

  const lenNum = html.match(/"lengthSeconds"\s*:\s*(\d+)/);
  if (lenNum && Number(lenNum[1]) > 0) return Number(lenNum[1]);

  const approxMs = html.match(/"approxDurationMs"\s*:\s*"(\d+)"/);
  if (approxMs && Number(approxMs[1]) >= 1000) return Math.round(Number(approxMs[1]) / 1000);

  const metaDur = html.match(/itemprop="duration"\s+content="(PT[^"]+)"/i);
  if (metaDur) {
    const parsed = parseIsoDuration(metaDur[1]);
    if (parsed > 0) return parsed;
  }

  return 0;
}

export async function fetchYouTubeWatchHtml(
  ytId: string,
  userId?: number,
  workerSignal?: AbortSignal,
  cookieHeader = getYouTubeCookieHeader(userId)
): Promise<string | null> {
  if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
  const combo = combineAbortSignals(AbortSignal.timeout(9000), workerSignal);
  try {
    const pageRes = await fetchMediaUrl(`https://www.youtube.com/watch?v=${ytId}`, {
      headers: {
        "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
        Cookie: cookieHeader,
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      },
      signal: combo.signal,
    });
    if (!pageRes.ok) return null;
    return await pageRes.text();
  } catch {
    if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
    return null;
  } finally {
    combo.cleanup();
  }
}

export async function fetchYouTubePlayerJson(
  ytId: string,
  userId?: number,
  workerSignal?: AbortSignal,
  cookieHeader = getYouTubeCookieHeader(userId)
): Promise<{
  duration: number;
  title?: string;
  author?: string;
  captionTracks?: Array<{ baseUrl?: string; languageCode?: string; kind?: string }>;
} | null> {
  if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
  const clients: Array<{
    clientName: string;
    clientVersion: string;
    userAgent: string;
    useCookies: boolean;
    androidSdkVersion?: number;
  }> = [
    {
      clientName: "WEB",
      clientVersion: "2.20241120.01.00",
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      useCookies: true,
    },
    {
      clientName: "ANDROID",
      clientVersion: "20.10.38",
      androidSdkVersion: 30,
      userAgent: "com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip",
      useCookies: false,
    },
    {
      clientName: "IOS",
      clientVersion: "20.10.4",
      userAgent: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
      useCookies: false,
    },
  ];

  let fallbackMeta: { duration: number; title?: string; author?: string } | null = null;
  for (const c of clients) {
    if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
    const combo = combineAbortSignals(AbortSignal.timeout(7000), workerSignal);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "User-Agent": c.userAgent,
      };
      if (c.useCookies && cookieHeader) headers.Cookie = cookieHeader;

      const res = await fetchMediaUrl("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
        method: "POST",
        headers,
        body: JSON.stringify({
          videoId: ytId,
          context: {
            client: {
              clientName: c.clientName,
              clientVersion: c.clientVersion,
              ...(c.androidSdkVersion ? { androidSdkVersion: c.androidSdkVersion } : {}),
              hl: "pt",
              gl: "BR",
            },
          },
        }),
        signal: combo.signal,
      });
      if (!res.ok) continue;
      const json = (await res.json()) as {
        videoDetails?: { lengthSeconds?: string; title?: string; author?: string };
        captions?: {
          playerCaptionsTracklistRenderer?: {
            captionTracks?: Array<{ baseUrl?: string; languageCode?: string; kind?: string }>;
          };
        };
      };
      const dur = Number(json?.videoDetails?.lengthSeconds || 0);
      const tracks = json?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (!fallbackMeta && (dur > 0 || json?.videoDetails?.title)) {
        fallbackMeta = {
          duration: dur > 0 ? dur : 0,
          title: json?.videoDetails?.title,
          author: json?.videoDetails?.author,
        };
      }
      if (tracks && tracks.length > 0) {
        return {
          duration: dur > 0 ? dur : fallbackMeta?.duration || 0,
          title: json?.videoDetails?.title || fallbackMeta?.title,
          author: json?.videoDetails?.author || fallbackMeta?.author,
          captionTracks: tracks,
        };
      }
    } catch {
      if (workerSignal?.aborted || isShuttingDown()) throw new ShutdownInterruptedError();
    } finally {
      combo.cleanup();
    }
  }
  return fallbackMeta;
}

function pickBestThumbnail(
  thumbs?: Array<{ url?: string; width?: number; height?: number; preference?: number }>
): string | null {
  if (!Array.isArray(thumbs) || thumbs.length === 0) return null;
  const valid = thumbs.filter((t) => typeof t?.url === "string" && /^https?:\/\//i.test(t.url));
  if (!valid.length) return null;
  valid.sort((a, b) => {
    const scoreA = (a.preference ?? 0) * 10000 + (a.width ?? 0) * (a.height ?? 0);
    const scoreB = (b.preference ?? 0) * 10000 + (b.width ?? 0) * (b.height ?? 0);
    return scoreB - scoreA;
  });
  return valid[0].url || null;
}

function signThumbnailProxyToken(imageUrl: string, refererUrl?: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      u: imageUrl,
      r: refererUrl || "",
      exp: Date.now() + 3600_000,
    })
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", getSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyThumbnailProxyToken(token: string): { url: string; referer: string } | null {
  try {
    const [payloadB64, sigB64] = String(token || "").split(".");
    if (!payloadB64 || !sigB64) return null;
    const expected = crypto.createHmac("sha256", getSecret()).update(payloadB64).digest();
    const actual = Buffer.from(sigB64, "base64url");
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      return null;
    }
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      u?: string;
      r?: string;
      exp?: number;
    };
    if (!parsed.u || typeof parsed.exp !== "number" || parsed.exp < Date.now()) {
      return null;
    }
    assertSafeExternalUrl(parsed.u);
    let referer = "";
    if (parsed.r) {
      try {
        referer = assertSafeExternalUrl(parsed.r).origin + "/";
      } catch {
        referer = "";
      }
    }
    return { url: parsed.u, referer };
  } catch {
    return null;
  }
}

export function getThumbnailProxyUrl(imageUrl: string | null | undefined, sourceUrl?: string | null): string | null {
  if (!imageUrl) return null;
  try {
    assertSafeExternalUrl(imageUrl);
    return `/api/videos/thumb-proxy?t=${encodeURIComponent(signThumbnailProxyToken(imageUrl, sourceUrl || undefined))}`;
  } catch {
    return null;
  }
}

export async function fetchSafeImageBuffer(
  url: string,
  refererUrl?: string
): Promise<{ buf: Buffer; contentType: string } | null> {
  try {
    assertSafeExternalUrl(url);
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_UA,
      Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    };
    if (refererUrl) {
      try {
        const refOrigin = assertSafeExternalUrl(refererUrl).origin;
        headers.Referer = `${refOrigin}/`;
      } catch {
        // ignore invalid referer
      }
    } else if (/kick\.com$/i.test(new URL(url).hostname)) {
      headers.Referer = "https://kick.com/";
    }
    const res = await fetchMediaUrl(url, {
      headers,
      signal: AbortSignal.timeout(7000),
    });
    const maxBytes = 5 * 1024 * 1024;
    const rawCt = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!res.ok || !res.body || Number(res.headers.get("content-length") || 0) > maxBytes) {
      await res.body?.cancel();
      return null;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    if (size < 300) return null;
    const buf = Buffer.concat(chunks, size);
    const detectedCt =
      buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP"
        ? "image/webp"
        : buf[0] === 0x89 && buf[1] === 0x50
          ? "image/png"
          : buf[0] === 0xff && buf[1] === 0xd8
            ? "image/jpeg"
            : ["image/avif", "image/gif", "image/apng", "image/webp", "image/png", "image/jpeg"].includes(rawCt)
              ? rawCt
              : "";
    if (!detectedCt) return null;
    return { buf, contentType: detectedCt };
  } catch {
    return null;
  }
}

export async function downloadThumbnail(
  url: string | null,
  destPath: string,
  refererUrl?: string
): Promise<boolean> {
  if (!url) return false;
  const img = await fetchSafeImageBuffer(url, refererUrl);
  if (!img) return false;
  try {
    fs.writeFileSync(destPath, img.buf);
    return true;
  } catch {
    return false;
  }
}

async function fetchKickThumbnail(rawUrl: string): Promise<{ thumbnail_url: string | null; title?: string; author?: string; is_live?: boolean }> {
  try {
    const parsed = new URL(rawUrl);
    if (!/(?:^|\.)kick\.com$/i.test(parsed.hostname)) return { thumbnail_url: null };
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_UA,
      Accept: "application/json, text/html;q=0.9, */*;q=0.8",
      Referer: "https://kick.com/",
      Origin: "https://kick.com",
    };

    const vodMatch = parsed.pathname.match(/\/videos\/([0-9a-f-]{8,})/i) || parsed.pathname.match(/^\/video\/([0-9a-f-]{8,})/i);
    if (vodMatch) {
      const r = await fetchMediaUrl(`https://kick.com/api/v1/video/${encodeURIComponent(vodMatch[1])}`, {
        headers,
        signal: AbortSignal.timeout(6000),
      }).catch(() => null);
      if (r?.ok) {
        const data = (await r.json()) as {
          thumbnail?: string | { src?: string; url?: string };
          livestream?: { session_title?: string; thumbnail?: { src?: string; url?: string }; channel?: { slug?: string; user?: { username?: string } } };
        };
        const thumb =
          (typeof data.thumbnail === "string" ? data.thumbnail : data.thumbnail?.src || data.thumbnail?.url) ||
          data.livestream?.thumbnail?.src ||
          data.livestream?.thumbnail?.url ||
          null;
        if (thumb) {
          return {
            thumbnail_url: thumb,
            title: data.livestream?.session_title,
            author: data.livestream?.channel?.user?.username || data.livestream?.channel?.slug,
          };
        }
      }
    }

    const clipMatch = parsed.pathname.match(/\/clips\/([A-Za-z0-9_-]+)/i);
    const clipId = clipMatch?.[1] || parsed.searchParams.get("clip");
    if (clipId) {
      const r = await fetchMediaUrl(`https://kick.com/api/v2/clips/${encodeURIComponent(clipId)}`, {
        headers,
        signal: AbortSignal.timeout(6000),
      }).catch(() => null);
      if (r?.ok) {
        const data = (await r.json()) as {
          clip?: { thumbnail_url?: string; title?: string; channel?: { username?: string; slug?: string } };
          thumbnail_url?: string;
        };
        const thumb = data.clip?.thumbnail_url || data.thumbnail_url || null;
        if (thumb) {
          return {
            thumbnail_url: thumb,
            title: data.clip?.title,
            author: data.clip?.channel?.username || data.clip?.channel?.slug,
          };
        }
      }
    }

    const chanMatch = parsed.pathname.match(/^\/([A-Za-z0-9_-]+)\/?$/);
    if (chanMatch && !["categories", "browse", "following", "transactions"].includes(chanMatch[1].toLowerCase())) {
      const r = await fetchMediaUrl(`https://kick.com/api/v2/channels/${encodeURIComponent(chanMatch[1])}`, {
        headers,
        signal: AbortSignal.timeout(6000),
      }).catch(() => null);
      if (r?.ok) {
        const data = (await r.json()) as {
          slug?: string;
          user?: { username?: string; profile_pic?: string };
          banner_image?: { url?: string };
          livestream?: { session_title?: string; is_live?: boolean; thumbnail?: { url?: string; src?: string } };
          previous_livestreams?: Array<{ thumbnail?: { src?: string; url?: string } }>;
        };
        const thumb =
          data.livestream?.thumbnail?.url ||
          data.livestream?.thumbnail?.src ||
          data.previous_livestreams?.[0]?.thumbnail?.src ||
          data.previous_livestreams?.[0]?.thumbnail?.url ||
          data.banner_image?.url ||
          data.user?.profile_pic ||
          null;
        if (thumb) {
          return {
            thumbnail_url: thumb,
            title: data.livestream?.session_title,
            author: data.user?.username || data.slug,
            is_live: Boolean(data.livestream?.is_live),
          };
        }
      }
    }

    const pageRes = await fetchMediaUrl(rawUrl, {
      headers: { ...headers, Accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(6000),
    }).catch(() => null);
    if (pageRes?.ok) {
      const html = await pageRes.text();
      const og =
        html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
      if (og?.[1] && /^https?:\/\//i.test(og[1])) {
        return { thumbnail_url: og[1] };
      }
    }
  } catch {
    // ignore Kick thumbnail fallback error
  }
  return { thumbnail_url: null };
}

async function probeWithYtDlp(url: string, userId?: number): Promise<YtDlpProbeResult> {
  if (!(await hasYtDlp())) {
    return { probe: null, error: "yt-dlp is not installed on the server" };
  }
  const { hostname } = assertVideoSourceUrl(url);
  const isYouTube = isYouTubeHost(hostname);
  const pot = isYouTube ? await checkPotProvider() : undefined;
  const potUrl = pot?.available ? pot.url : undefined;
  const cookies = getMediaCookies(hostname, userId);
  const hasCookies = Boolean(cookies);

  const attempts: Array<{
    useCookies: boolean;
    potUrl?: string;
    ipv4?: boolean;
    extractorArgs?: string;
    impersonate?: string;
  }> = isYouTube
    ? potUrl
      ? [
          { useCookies: false, potUrl },
          { useCookies: false, potUrl, ipv4: true, extractorArgs: "youtube:player_client=mweb,tv_simply,web_safari" },
          ...(hasCookies ? [{ useCookies: true, potUrl, ipv4: true }] : []),
        ]
      : [{ useCookies: true }]
    : [{ useCookies: hasCookies }, { useCookies: hasCookies, impersonate: "chrome" }];

  // A full YouTube manifest can contain megabytes of signed subtitle URLs.
  const metadataArgs = isYouTube
    ? ["--print", "%(.{_type,title,uploader,channel,duration,height,thumbnail,is_live,format_id})j"]
    : ["--dump-single-json"];
  let lastErr = "";
  for (let i = 0; i < attempts.length; i++) {
    const att = attempts[i];
    try {
      const { stdout } = await withYtDlpArgs(att.useCookies ? cookies : undefined, {
        quiet: true, potUrl: att.potUrl, ipv4: att.ipv4,
        extractorArgs: att.extractorArgs, impersonate: att.impersonate,
      }, (baseArgs) => execFileAsync("yt-dlp", [...metadataArgs, "--no-download", ...baseArgs, "--", ytDlpVideoUrl(url)], {
        env: ytDlpEnv(),
        timeout: 25000,
        maxBuffer: 10 * 1024 * 1024,
      }));
      const info = JSON.parse(stdout) as {
        _type?: string;
        title?: string;
        uploader?: string;
        channel?: string;
        duration?: number;
        height?: number;
        thumbnail?: string;
        thumbnails?: Array<{ url?: string; width?: number; height?: number; preference?: number }>;
        is_live?: boolean;
        url?: string;
        manifest_url?: string;
        format_id?: string;
        formats?: unknown[];
        entries?: unknown[];
      };

      const hasPlayableMedia =
        Boolean(info.format_id) || Boolean(info.url) ||
        Boolean(info.manifest_url) ||
        (Array.isArray(info.formats) && info.formats.length > 0);
      if (info._type === "playlist" && !hasPlayableMedia) {
        return {
          probe: null,
          error: "Paste the direct link to a video or livestream, not a channel or playlist.",
          notSupported: true,
        };
      }

      const duration = Number(info.duration || 0);
      const thumb = info.thumbnail || pickBestThumbnail(info.thumbnails);
      return {
        probe: {
          title: info.title || url,
          author: info.uploader || info.channel || "External link",
          duration: duration > 0 ? Math.round(duration) : 0,
          duration_detected: duration > 0,
          resolution: info.height ? `${info.height}p` : null,
          thumbnail_url: thumb,
          is_live: Boolean(info.is_live),
        },
      };
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr || "";
      lastErr = lastLine(stderr) || (err instanceof Error ? err.message : String(err));
      log.warn("yt-dlp", "failed to read metadata", lastErr || err);

      // Don't burn attempts retrying clearly unsupported/missing URLs unless it's a 403/bot/auth challenge.
      const retryable =
        /HTTP Error 403|Forbidden|Cloudflare|impersonat|Sign in to confirm|not a bot|player response|cookies|login required|authentication/i.test(
          stderr + "\n" + lastErr
        );
      if (!retryable) break;
    }
  }

  const notSupported =
    /Unsupported URL|Unable to extract|No video formats found|HTTP Error 404|Video unavailable|is offline|not currently live|currently offline|does not exist|Private video/i.test(
      lastErr
    );
  return {
    probe: null,
    error: lastErr ? translateDownloadError(lastErr, isYouTube) : undefined,
    notSupported,
  };
}

async function probeDirectMediaUrl(url: string): Promise<MediaProbe | null> {
  const parsed = assertVideoSourceUrl(url);
  const isDirectFile = DIRECT_VIDEO_FILE_RE.test(parsed.pathname);
  try {
    const head = await fetchMediaUrl(url, {
      method: "HEAD",
      headers: { "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(5000),
    });
    const contentType = head.headers.get("content-type")?.toLowerCase() || "";
    if (!head.ok || !(contentType.startsWith("video/") || (isDirectFile && contentType.includes("octet-stream")))) {
      return null;
    }
    return {
      title: parsed.hostname + parsed.pathname,
      author: "External link",
      duration: 180,
      duration_detected: false,
      resolution: null,
      thumbnail_url: null,
    };
  } catch {
    return null;
  }
}

function cacheProbe(userId: number | undefined, url: string, probe: MediaProbe): MediaProbe {
  const key = `${userId ?? 0}:${url}`;
  verifiedProbeCache.set(key, { probe, expiresAt: Date.now() + 10 * 60_000 });
  if (verifiedProbeCache.size > 300) {
    const firstKey = verifiedProbeCache.keys().next().value;
    if (firstKey) verifiedProbeCache.delete(firstKey);
  }
  return probe;
}

function finalizeProbeResult(url: string, probe: MediaProbe, userId?: number): MediaProbe {
  const out: MediaProbe = {
    ...probe,
    duration: probe.duration > 0 ? probe.duration : 180,
    thumbnail_proxy_url: probe.thumbnail_url ? getThumbnailProxyUrl(probe.thumbnail_url, url) : null,
  };
  return cacheProbe(userId, url, out);
}

export async function ensureSupportedVideoUrl(
  url: string,
  userId: number,
  clientMeta?: Partial<MediaProbe>
): Promise<MediaProbe> {
  assertValidVideoCandidateUrl(url);
  const cached = verifiedProbeCache.get(`${userId}:${url}`);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      ...cached.probe,
      ...(clientMeta?.title ? { title: clientMeta.title } : {}),
      ...(clientMeta?.author ? { author: clientMeta.author } : {}),
      ...(typeof clientMeta?.duration === "number" && clientMeta.duration > 0
        ? { duration: clientMeta.duration }
        : {}),
    };
  }
  return await probeUrlMetadata(url, userId);
}

export async function probeUrlMetadata(url: string, userId?: number): Promise<MediaProbe> {
  const parsed = assertValidVideoCandidateUrl(url);
  const ytId = extractYouTubeId(url);

  const direct = await probeDirectMediaUrl(url);
  if (direct) {
    return finalizeProbeResult(url, direct, userId);
  }

  let title = parsed.hostname + parsed.pathname;
  let author = "External link";
  let duration = 0;
  let duration_detected = false;
  let thumbnail_url: string | null = ytId
    ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`
    : null;
  let resolution: string | null = null;
  let is_live = false;

  const ytDlpAvailable = await hasYtDlp();
  let ytDlpRes: YtDlpProbeResult = { probe: null };

  if (ytDlpAvailable) {
    ytDlpRes = await probeWithYtDlp(url, userId);
    if (ytDlpRes.probe) {
      title = ytDlpRes.probe.title || title;
      author = ytDlpRes.probe.author || author;
      if (ytDlpRes.probe.duration_detected && ytDlpRes.probe.duration > 0) {
        duration = ytDlpRes.probe.duration;
        duration_detected = true;
      }
      if (ytDlpRes.probe.resolution) resolution = ytDlpRes.probe.resolution;
      if (ytDlpRes.probe.thumbnail_url) thumbnail_url = ytDlpRes.probe.thumbnail_url;
      is_live = Boolean(ytDlpRes.probe.is_live);

      if (!thumbnail_url && /(?:^|\.)kick\.com$/i.test(parsed.hostname)) {
        const kickMeta = await fetchKickThumbnail(url);
        if (kickMeta.thumbnail_url) thumbnail_url = kickMeta.thumbnail_url;
      }

      return finalizeProbeResult(
        url,
        { title, author, duration, duration_detected, resolution, thumbnail_url, is_live },
        userId
      );
    }
  }

  if (ytId) {
    let oembedOk = false;
    try {
      const oe = await fetchMediaUrl(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
        { signal: AbortSignal.timeout(6000) }
      );
      if (oe.ok) {
        oembedOk = true;
        const data = (await oe.json()) as {
          title?: string;
          author_name?: string;
          thumbnail_url?: string;
        };
        if (data.title && title === parsed.hostname + parsed.pathname) title = data.title;
        if (data.author_name && author === "External link") author = data.author_name;
        if (data.thumbnail_url && !thumbnail_url) thumbnail_url = data.thumbnail_url;
        if (!resolution) resolution = "1080p";
      }
    } catch {
      // ignore oembed failure
    }

    const html = await fetchYouTubeWatchHtml(ytId, userId);
    if (html) {
      const d = extractDurationFromWatchHtml(html);
      if (d > 0) {
        duration = d;
        duration_detected = true;
      }
      const titleMatch = html.match(/"title":"([^"]{2,180})","lengthSeconds"/);
      if (titleMatch && title === parsed.hostname + parsed.pathname) {
        try {
          title = JSON.parse(`"${titleMatch[1]}"`) as string;
        } catch {
          // ignore
        }
      }
    }

    if (!duration_detected) {
      const player = await fetchYouTubePlayerJson(ytId, userId);
      if (player && player.duration > 0) {
        duration = player.duration;
        duration_detected = true;
      }
      if (player?.title && title === parsed.hostname + parsed.pathname) {
        title = player.title;
      }
      if (player?.author && author === "External link") {
        author = player.author;
      }
    }

    if (ytDlpRes.notSupported && !oembedOk && !duration_detected) {
      throw new UnsupportedVideoUrlError(ytDlpRes.error || "Video is unavailable or unsupported.");
    }
    if (!oembedOk && !duration_detected && title === parsed.hostname + parsed.pathname) {
      throw new UnsupportedVideoUrlError(ytDlpRes.error || "Video not found or unavailable.");
    }

    return finalizeProbeResult(
      url,
      { title, author, duration, duration_detected, resolution, thumbnail_url, is_live },
      userId
    );
  }

  throw new UnsupportedVideoUrlError(
    ytDlpAvailable
      ? ytDlpRes.error || "Unsupported URL or no video found at this link."
      : "Unsupported URL or video downloader is unavailable on this server."
  );
}
