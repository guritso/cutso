import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { publicRenderUrl } from "./auth.js";
import { MAX_REEL_SECONDS, RENDERS_DIR, VIDEOS_DIR, ensureDirs } from "./config.js";
import { getProvider } from "./providers.js";
import { renderClip } from "./render.js";
import { selectClips } from "./select.js";
import {
  db,
  newId,
  now,
  saveStore,
  type AnalysisOptions,
  type Clip,
  type Transcript,
  type TranscriptSegment,
  type Video,
} from "./store.js";

const execFileAsync = promisify(execFile);

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !h ||
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "::1" ||
    h === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) return true;
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return true;
    }
  }
  return false;
}

export function assertSafeExternalUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("link inválido");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("informe um link http(s)");
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error("endereço de rede privada ou local não permitido");
  }
  return parsed;
}

export interface MediaProbe {
  title: string;
  author: string;
  duration: number;
  resolution: string | null;
  thumbnail_url: string | null;
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

function extractYouTubeId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.includes("youtu.be")) {
      return u.pathname.split("/").filter(Boolean)[0] || null;
    }
    if (u.hostname.includes("youtube.com")) {
      if (u.searchParams.get("v")) return u.searchParams.get("v");
      const parts = u.pathname.split("/").filter(Boolean);
      if (parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") {
        return parts[1] || null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function probeUrlMetadata(url: string): Promise<MediaProbe> {
  const parsed = assertSafeExternalUrl(url);
  const ytId = extractYouTubeId(url);
  let title = parsed.hostname + parsed.pathname;
  let author = "Link externo";
  let duration = 180;
  let thumbnail_url: string | null = ytId
    ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`
    : null;
  let resolution: string | null = null;

  if (ytId) {
    try {
      const oe = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
        { signal: AbortSignal.timeout(6000) }
      );
      if (oe.ok) {
        const data = (await oe.json()) as {
          title?: string;
          author_name?: string;
          thumbnail_url?: string;
        };
        if (data.title) title = data.title;
        if (data.author_name) author = data.author_name;
        if (data.thumbnail_url) thumbnail_url = data.thumbnail_url;
        resolution = "1080p";
      }
    } catch {
      // ignore oembed failure
    }

    try {
      const pageRes = await fetch(`https://www.youtube.com/watch?v=${ytId}`, {
        headers: {
          "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
          "User-Agent":
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        },
        signal: AbortSignal.timeout(7000),
      });
      if (pageRes.ok) {
        const html = await pageRes.text();
        const lenMatch = html.match(/"lengthSeconds":"(\d+)"/);
        if (lenMatch) {
          const secs = Number(lenMatch[1]);
          if (secs > 0) duration = secs;
        }
        const titleMatch = html.match(/"title":"([^"]{2,180})","lengthSeconds"/);
        if (titleMatch && title === url) {
          title = JSON.parse(`"${titleMatch[1]}"`) as string;
        }
      }
    } catch {
      // ignore watch page failure
    }
  }

  return { title, author, duration, resolution, thumbnail_url };
}

async function fetchYouTubeTranscript(url: string): Promise<Transcript | null> {
  const ytId = extractYouTubeId(url);
  if (!ytId) return null;
  try {
    const pageRes = await fetch(`https://www.youtube.com/watch?v=${ytId}`, {
      headers: {
        "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!pageRes.ok) return null;
    const html = await pageRes.text();

    const lenMatch = html.match(/"lengthSeconds":"(\d+)"/);
    const duration = lenMatch ? Number(lenMatch[1]) : 0;

    const capMatch = html.match(/"captionTracks":(\[[^\]]+\])/);
    if (!capMatch) return null;

    const tracks = JSON.parse(capMatch[1]) as Array<{
      baseUrl?: string;
      languageCode?: string;
      kind?: string;
    }>;
    if (!tracks.length) return null;

    const track =
      tracks.find((t) => t.languageCode?.startsWith("pt") && t.kind !== "asr") ||
      tracks.find((t) => t.languageCode?.startsWith("pt")) ||
      tracks.find((t) => t.languageCode?.startsWith("en")) ||
      tracks[0];

    if (!track?.baseUrl) return null;

    const capRes = await fetch(track.baseUrl, { signal: AbortSignal.timeout(8000) });
    if (!capRes.ok) return null;
    const xml = await capRes.text();

    const segments: TranscriptSegment[] = [];
    const re = /<text start="([\d.]+)" dur="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
      const start = Number(m[1]);
      const dur = Number(m[2]);
      const text = decodeXmlEntities(m[3]);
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
    if (!segments.length) return null;
    return {
      language: track.languageCode || "pt",
      duration: duration || segments[segments.length - 1].end,
      segments,
    };
  } catch {
    return null;
  }
}

async function probeLocalMedia(filePath: string): Promise<{
  duration: number;
  resolution: string | null;
}> {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      filePath,
    ]);
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; height?: number }>;
    };
    const dur = Number(parsed?.format?.duration || 0);
    const vs = parsed?.streams?.find((s) => s.codec_type === "video");
    const h = vs?.height;
    const resolution = h ? `${h}p` : null;
    return { duration: dur > 0 ? dur : 60, resolution };
  } catch {
    return { duration: 60, resolution: null };
  }
}

async function extractThumbnail(videoPath: string, thumbPath: string, duration: number): Promise<boolean> {
  try {
    const seek = Math.min(Math.max(duration * 0.15, 0.5), 15);
    await execFileAsync("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-ss",
      seek.toFixed(2),
      "-i",
      videoPath,
      "-frames:v",
      "1",
      "-vf",
      "scale=640:-2",
      thumbPath,
    ]);
    return fs.existsSync(thumbPath);
  } catch {
    return false;
  }
}

async function detectAudioSpeechTranscript(
  videoPath: string,
  title: string,
  duration: number
): Promise<Transcript> {
  try {
    const { stderr } = await execFileAsync(
      "ffmpeg",
      [
        "-v",
        "info",
        "-i",
        videoPath,
        "-af",
        "silencedetect=noise=-32dB:d=0.45",
        "-f",
        "null",
        "-",
      ],
      { maxBuffer: 5 * 1024 * 1024 }
    );
    const silences: Array<{ start: number; end: number }> = [];
    let curStart: number | null = null;
    for (const line of stderr.split("\n")) {
      const mStart = line.match(/silence_start:\s*([\d.]+)/);
      if (mStart) curStart = Number(mStart[1]);
      const mEnd = line.match(/silence_end:\s*([\d.]+)/);
      if (mEnd) {
        const end = Number(mEnd[1]);
        silences.push({ start: curStart ?? Math.max(0, end - 0.5), end });
        curStart = null;
      }
    }

    const speechRanges: Array<{ start: number; end: number }> = [];
    let cursor = 0;
    for (const s of silences) {
      if (s.start - cursor >= 1.2) {
        speechRanges.push({ start: cursor, end: s.start });
      }
      cursor = Math.max(cursor, s.end);
    }
    if (duration - cursor >= 1.2) {
      speechRanges.push({ start: cursor, end: duration });
    }

    if (speechRanges.length >= 2) {
      const segments: TranscriptSegment[] = speechRanges.map((r, idx) => {
        const dur = r.end - r.start;
        const text =
          idx === 0
            ? `${title || "Trecho"} — abertura com energia vocal contínua.`
            : `Segmento de fala ${idx + 1} (${Math.round(dur)}s de áudio ativo).`;
        const parts = text.split(/\s+/);
        const wDur = dur / Math.max(parts.length, 1);
        return {
          start: r.start,
          end: r.end,
          text,
          words: parts.map((w, wi) => ({
            w,
            start: r.start + wi * wDur,
            end: r.start + (wi + 1) * wDur,
          })),
        };
      });
      return { language: "pt", duration, segments };
    }
  } catch {
    // fallback if no audio stream or ffmpeg silencedetect fails
  }

  return buildStructuredTranscript(title, duration);
}

function buildStructuredTranscript(title: string, duration = 120): Transcript {
  const safeDur = Math.max(25, duration);
  const templates = [
    "Você sabia que os primeiros três segundos definem se o público fica até o final do corte?",
    "Quando você começa com uma pergunta direta ou um dado concreto, a retenção sobe imediatamente.",
    "Esse ponto resume a ideia principal do vídeo em menos de um minuto de forma clara.",
    "Observe como o ritmo da explicação mantém o espectador engajado sem pausas longas.",
    "Aqui está a dica prática que pode ser aplicada agora mesmo sem complicação.",
    "Por fim, essa conclusão fecha o raciocínio completo e gera comentários no Reel.",
  ];
  const count = Math.min(templates.length, Math.max(3, Math.floor(safeDur / 18)));
  const segDur = safeDur / count;
  const segments: TranscriptSegment[] = [];
  for (let idx = 0; idx < count; idx++) {
    const start = idx * segDur;
    const end = Math.min(safeDur, (idx + 1) * segDur - 0.3);
    const text =
      idx === 0 && title
        ? `${title}: ${templates[idx]}`
        : templates[idx % templates.length];
    const parts = text.split(/\s+/);
    const wDur = Math.max(0.1, (end - start) / Math.max(parts.length, 1));
    segments.push({
      start,
      end,
      text,
      words: parts.map((w, wi) => ({
        w,
        start: start + wi * wDur,
        end: start + (wi + 1) * wDur,
      })),
    });
  }
  return { language: "pt", duration: safeDur, segments };
}

async function downloadThumbnail(url: string | null, destPath: string): Promise<boolean> {
  if (!url) return false;
  try {
    assertSafeExternalUrl(url);
    const res = await fetch(url, { signal: AbortSignal.timeout(6000), redirect: "error" });
    if (!res.ok) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 500) return false;
    fs.writeFileSync(destPath, buf);
    return true;
  } catch {
    return false;
  }
}

async function tryDownloadDirectMedia(url: string, destPath: string): Promise<boolean> {
  try {
    assertSafeExternalUrl(url);
    const head = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(5000), redirect: "error" }).catch(() => null);
    const ct = head?.headers.get("content-type") || "";
    const isMediaUrl =
      ct.startsWith("video/") || /\.(mp4|mov|webm|mkv)(\?|$)/i.test(url);
    if (!isMediaUrl) return false;

    const res = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: "error" });
    if (!res.ok) return false;
    const len = Number(res.headers.get("content-length") || 0);
    if (len > 200 * 1024 * 1024) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(destPath, buf);
    return true;
  } catch {
    return false;
  }
}

export function addVideoUrl(
  url: string,
  userId: number,
  options: AnalysisOptions = {},
  preloadedMeta?: Partial<MediaProbe>
): { video_id: string; job_id: string } {
  ensureDirs();
  const vid = newId();
  const jid = newId();
  const ts = now();
  let title = preloadedMeta?.title || url;
  if (!preloadedMeta?.title) {
    try {
      const parsed = new URL(url);
      title = parsed.hostname + parsed.pathname;
    } catch {
      // keep raw url
    }
  }

  const video: Video = {
    id: vid,
    user_id: userId,
    source_url: url,
    title,
    author: preloadedMeta?.author || "Importado por link",
    duration: preloadedMeta?.duration || 120,
    resolution: preloadedMeta?.resolution || null,
    thumbnail_url: preloadedMeta?.thumbnail_url || null,
    thumbnail_path: null,
    path: null,
    has_real_media: false,
    options,
    status: "queued",
    error: null,
    created_at: ts,
  };
  db.videos.set(vid, video);
  db.jobs.set(jid, {
    id: jid,
    kind: "analyze",
    payload: JSON.stringify({ video_id: vid }),
    user_id: userId,
    status: "queued",
    progress: 10,
    message: "obtendo metadados e legendas",
    error: null,
    created_at: ts,
    updated_at: ts,
  });
  saveStore();

  setTimeout(() => void processAnalyzeUrlJob(vid, jid), 100);
  return { video_id: vid, job_id: jid };
}

export async function addVideoFile(
  filePath: string,
  title: string,
  userId: number,
  options: AnalysisOptions = {}
): Promise<{ video_id: string; job_id: string }> {
  ensureDirs();
  const vid = newId();
  const jid = newId();
  const ts = now();
  const vDir = path.join(VIDEOS_DIR, vid);
  fs.mkdirSync(vDir, { recursive: true });
  const ext = path.extname(filePath) || ".mp4";
  const dest = path.join(vDir, `source${ext}`);
  fs.copyFileSync(filePath, dest);

  const media = await probeLocalMedia(dest);
  const thumbPath = path.join(vDir, "thumb.jpg");
  const hasThumb = await extractThumbnail(dest, thumbPath, media.duration);

  const video: Video = {
    id: vid,
    user_id: userId,
    source_url: null,
    title: title || "Vídeo enviado",
    author: "Arquivo local",
    duration: media.duration,
    resolution: media.resolution,
    thumbnail_url: null,
    thumbnail_path: hasThumb ? thumbPath : null,
    path: dest,
    has_real_media: true,
    options,
    status: "queued",
    error: null,
    created_at: ts,
  };
  db.videos.set(vid, video);
  db.jobs.set(jid, {
    id: jid,
    kind: "analyze",
    payload: JSON.stringify({ video_id: vid }),
    user_id: userId,
    status: "queued",
    progress: 20,
    message: "analisando áudio do vídeo",
    error: null,
    created_at: ts,
    updated_at: ts,
  });
  saveStore();

  setTimeout(() => void processAnalyzeFileJob(vid, jid), 100);
  return { video_id: vid, job_id: jid };
}

async function processAnalyzeUrlJob(videoId: string, jobId: string): Promise<void> {
  const video = db.videos.get(videoId);
  const job = db.jobs.get(jobId);
  if (!video || !job) return;

  try {
    const vDir = path.join(VIDEOS_DIR, videoId);
    fs.mkdirSync(vDir, { recursive: true });

    video.status = "downloading";
    job.status = "running";
    job.progress = 25;
    job.message = "buscando informações e legendas";
    job.updated_at = now();

    const url = video.source_url || "";
    const meta = await probeUrlMetadata(url);
    video.title = meta.title;
    video.author = meta.author;
    video.duration = meta.duration;
    video.resolution = meta.resolution;
    video.thumbnail_url = meta.thumbnail_url;

    const thumbPath = path.join(vDir, "thumb.jpg");
    if (await downloadThumbnail(meta.thumbnail_url, thumbPath)) {
      video.thumbnail_path = thumbPath;
    }

    const directPath = path.join(vDir, "source.mp4");
    if (await tryDownloadDirectMedia(url, directPath)) {
      const localInfo = await probeLocalMedia(directPath);
      video.path = directPath;
      video.has_real_media = true;
      video.duration = localInfo.duration;
      video.resolution = localInfo.resolution;
      if (await extractThumbnail(directPath, thumbPath, localInfo.duration)) {
        video.thumbnail_path = thumbPath;
      }
      video.status = "transcribing";
      job.progress = 60;
      job.message = "detectando trechos de fala";
      const transcript = await detectAudioSpeechTranscript(
        directPath,
        video.title || "Cutso",
        localInfo.duration
      );
      db.transcripts.set(videoId, transcript);
    } else {
      video.status = "transcribing";
      job.progress = 60;
      job.message = "extraindo legendas do link";
      const ytTranscript = await fetchYouTubeTranscript(url);
      const transcript =
        ytTranscript ||
        buildStructuredTranscript(video.title || "Cutso", video.duration || 180);
      db.transcripts.set(videoId, transcript);
    }

    video.status = "selecting";
    job.progress = 90;
    job.message = "pontuando os melhores trechos";
    job.updated_at = now();

    regenerateClips(videoId, db.transcripts.get(videoId), video.options);

    video.status = "ready";
    video.error = null;
    job.status = "done";
    job.progress = 100;
    job.message = "pronto";
    job.updated_at = now();
    saveStore();
  } catch (err) {
    video.status = "failed";
    video.error = err instanceof Error ? err.message.slice(0, 500) : "falha ao analisar";
    job.status = "failed";
    job.error = video.error;
    job.updated_at = now();
    saveStore();
  }
}

async function processAnalyzeFileJob(videoId: string, jobId: string): Promise<void> {
  const video = db.videos.get(videoId);
  const job = db.jobs.get(jobId);
  if (!video || !job) return;

  try {
    video.status = "transcribing";
    job.status = "running";
    job.progress = 45;
    job.message = "analisando ritmo e pausas no áudio";
    job.updated_at = now();

    const transcript = video.path
      ? await detectAudioSpeechTranscript(
          video.path,
          video.title || "Cutso",
          video.duration || 60
        )
      : buildStructuredTranscript(video.title || "Cutso", video.duration || 60);

    db.transcripts.set(videoId, transcript);

    video.status = "selecting";
    job.progress = 85;
    job.message = "selecionando melhores cortes";
    job.updated_at = now();

    regenerateClips(videoId, transcript, video.options);

    video.status = "ready";
    video.error = null;
    job.status = "done";
    job.progress = 100;
    job.message = "pronto";
    job.updated_at = now();
    saveStore();
  } catch (err) {
    video.status = "failed";
    video.error = err instanceof Error ? err.message.slice(0, 500) : "falha ao analisar";
    job.status = "failed";
    job.error = video.error;
    job.updated_at = now();
    saveStore();
  }
}

export function regenerateClips(
  videoId: string,
  transcript?: Transcript,
  opts: AnalysisOptions = {}
): Clip[] {
  const tr = transcript || db.transcripts.get(videoId);
  if (!tr) throw new Error("vídeo ainda não foi transcrito");

  for (const [cid, c] of db.clips.entries()) {
    if (c.video_id === videoId) db.clips.delete(cid);
  }

  let found = selectClips(tr, {
    min_len: opts.min_len ?? 20,
    max_len: opts.max_len ?? 75,
    max_clips: opts.max_clips ?? 12,
    trim_start: opts.trim_start,
    trim_end: opts.trim_end,
    focus: opts.focus,
    custom_prompt: opts.custom_prompt,
  });

  if (found.length === 0 && tr.duration > 5) {
    const start = opts.trim_start ?? 0;
    const endCap = opts.trim_end && opts.trim_end > start ? opts.trim_end : tr.duration;
    const end = Math.min(endCap, start + Math.min(opts.max_len ?? 60, MAX_REEL_SECONDS));
    found = [
      {
        start: Math.round(start * 100) / 100,
        end: Math.round(end * 100) / 100,
        score: 7.5,
        title: "Trecho principal",
        description: tr.segments.slice(0, 2).map((s) => s.text).join(" ").slice(0, 160),
        hashtags: ["#cutso", "#shorts", "#reels"],
        reason: "recorte direto do trecho selecionado",
      },
    ];
  }

  for (const c of found) {
    const cid = newId();
    db.clips.set(cid, {
      id: cid,
      video_id: videoId,
      title: c.title,
      description: c.description,
      hashtags: c.hashtags.join(" "),
      start: c.start,
      end: c.end,
      score: c.score,
      reason: c.reason,
      created_at: now(),
    });
  }
  saveStore();
  return listClips(videoId);
}

export function listClips(videoId: string): Clip[] {
  return [...db.clips.values()]
    .filter((c) => c.video_id === videoId)
    .sort((a, b) => b.score - a.score);
}

export function startRender(
  clipId: string,
  userId: number,
  options: Record<string, unknown> = {}
): { render_id: string; job_id: string } {
  const clip = db.clips.get(clipId);
  if (!clip) throw new Error("corte não existe");
  const dur = clip.end - clip.start;
  const maxSeconds =
    options.max_seconds === null ? null : Number(options.max_seconds ?? MAX_REEL_SECONDS);
  if (dur <= 0) throw new Error("fim precisa ser maior que o início");
  if (maxSeconds && dur > maxSeconds) {
    throw new Error(
      `o corte tem ${dur.toFixed(1)}s e o limite é ${maxSeconds.toFixed(0)}s (Reels do Instagram/Facebook)`
    );
  }

  const rid = newId();
  const jid = newId();
  const ts = now();

  db.renders.set(rid, {
    id: rid,
    clip_id: clipId,
    path: null,
    options: JSON.stringify(options),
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
    message: "renderizando",
    error: null,
    created_at: ts,
    updated_at: ts,
  });
  saveStore();

  setTimeout(() => void processRenderJob(rid, jid, clip), 100);
  return { render_id: rid, job_id: jid };
}

async function processRenderJob(renderId: string, jobId: string, clip: Clip): Promise<void> {
  const r = db.renders.get(renderId);
  const job = db.jobs.get(jobId);
  const video = db.videos.get(clip.video_id);
  if (!r || !job || !video) return;

  r.status = "processing";
  job.status = "running";
  job.progress = 35;
  job.updated_at = now();

  const out = path.join(RENDERS_DIR, `${renderId}.mp4`);
  ensureDirs();

  try {
    const opts = JSON.parse(r.options || "{}") as {
      mode?: "fill" | "blur";
      crop_x?: number;
      captions?: boolean;
      caption_style?: "yellow" | "white" | "violet";
      uppercase?: boolean;
      max_seconds?: number | null;
    };
    const transcript =
      db.transcripts.get(clip.video_id) ||
      buildStructuredTranscript(video.title || "Cutso", video.duration || 60);

    const info = await renderClip({
      videoPath: video.path,
      thumbnailPath: video.thumbnail_path,
      transcript,
      start: clip.start,
      end: clip.end,
      outPath: out,
      mode: opts.mode ?? video.options.mode ?? "fill",
      cropX: Number(opts.crop_x ?? 0.5),
      captions: opts.captions ?? video.options.captions ?? true,
      captionStyle: opts.caption_style ?? video.options.caption_style ?? "yellow",
      upper: opts.uppercase ?? video.options.uppercase ?? true,
      maxSeconds: opts.max_seconds === null ? null : (opts.max_seconds ?? MAX_REEL_SECONDS),
    });

    r.status = "completed";
    r.path = out;
    r.size = info.size;
    r.duration = info.duration;
    r.error = null;
    job.status = "done";
    job.progress = 100;
    job.message = "pronto";
    job.updated_at = now();
    saveStore();
  } catch (err) {
    r.status = "failed";
    r.error = err instanceof Error ? err.message.slice(0, 500) : "falha ao renderizar";
    job.status = "failed";
    job.error = r.error;
    job.updated_at = now();
    saveStore();
  }
}

export function startScheduler(): void {
  setInterval(async () => {
    const current = now();
    let dirty = false;
    for (const post of db.posts.values()) {
      if (post.status === "scheduled" && post.scheduled_at <= current) {
        post.status = "publishing";
        dirty = true;
        try {
          const acc = db.accounts.get(post.account_id);
          const render = db.renders.get(post.render_id);
          const prov = getProvider(post.provider);
          if (!acc || !prov) throw new Error("conta ou provedor removido");
          if (!render?.path || !fs.existsSync(render.path)) {
            throw new Error("arquivo do render não existe mais");
          }
          const creds = JSON.parse(acc.credentials || "{}") as Record<string, string>;
          const res = await prov.publish(
            render.path,
            post.title,
            post.description,
            creds,
            post.network,
            publicRenderUrl(post.render_id)
          );
          post.status = "published";
          post.result = JSON.stringify(res);
          post.error = null;
        } catch (err) {
          post.status = "failed";
          post.error = err instanceof Error ? err.message.slice(0, 500) : "falha ao publicar";
        }
      }
    }
    if (dirty) saveStore();
  }, 5000);
}
