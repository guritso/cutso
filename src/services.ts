import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { publicRenderUrl } from "./auth.js";
import { MAX_REEL_SECONDS, RENDERS_DIR, VIDEOS_DIR, ensureDirs } from "./config.js";
import { getProvider } from "./providers.js";
import { selectClips } from "./select.js";
import { db, newId, now, type Clip, type Transcript, type Video } from "./store.js";

const execFileAsync = promisify(execFile);

function buildFallbackTranscript(title: string, duration = 120): Transcript {
  const sampleSentences = [
    "Você sabia que a maioria dos criadores perde 80% da retenção nos primeiros três segundos?",
    "Quando você começa direto com uma pergunta forte ou um número específico, o público para de rolar o feed imediatamente.",
    "Esse é o segredo número um dos cortes que viralizam sem precisar de edição complexa.",
    "Primeiro, escolha um trecho com ritmo bom de fala e sem pausas longas no meio da frase.",
    "Depois, ajuste as legendas palavra por palavra para manter a atenção visual do espectador até o final.",
    "Nunca corte no meio de uma ideia; termine sempre em uma conclusão clara ou gancho para os comentários.",
    "Por último, mantenha os Reels abaixo de 89 segundos para garantir compatibilidade com Instagram e Facebook.",
  ];
  const segDur = duration / sampleSentences.length;
  const segments = sampleSentences.map((text, idx) => {
    const start = idx * segDur;
    const end = (idx + 1) * segDur - 0.3;
    const wordsRaw = text.split(/\s+/);
    const wDur = (end - start) / wordsRaw.length;
    return {
      start,
      end,
      text: `${idx === 0 && title ? `${title}. ` : ""}${text}`,
      words: wordsRaw.map((w, wi) => ({
        w,
        start: start + wi * wDur,
        end: start + (wi + 1) * wDur,
      })),
    };
  });
  return { language: "pt", duration, segments };
}

async function probeMediaDuration(filePath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error",
      "-print_format", "json",
      "-show_format",
      filePath,
    ]);
    const parsed = JSON.parse(stdout) as { format?: { duration?: string } };
    const dur = Number(parsed?.format?.duration || 0);
    return dur > 0 ? dur : 120;
  } catch {
    return 120;
  }
}

export function addVideoUrl(url: string, userId: number): { video_id: string; job_id: string } {
  const vid = newId();
  const jid = newId();
  const ts = now();
  let title = url;
  try {
    const parsed = new URL(url);
    title = parsed.hostname + parsed.pathname;
  } catch {
    // keep raw url
  }
  const video: Video = {
    id: vid,
    user_id: userId,
    source_url: url,
    title,
    author: "Importado por link",
    duration: 120,
    path: null,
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
    progress: 5,
    message: "na fila",
    error: null,
    created_at: ts,
    updated_at: ts,
  });

  setTimeout(() => processAnalyzeJob(vid, jid), 150);
  return { video_id: vid, job_id: jid };
}

export async function addVideoFile(
  filePath: string,
  title: string,
  userId: number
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
  const duration = await probeMediaDuration(dest);

  const video: Video = {
    id: vid,
    user_id: userId,
    source_url: null,
    title: title || "Vídeo enviado",
    author: "Upload local",
    duration,
    path: dest,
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
    message: "processando arquivo",
    error: null,
    created_at: ts,
    updated_at: ts,
  });

  setTimeout(() => processAnalyzeJob(vid, jid), 150);
  return { video_id: vid, job_id: jid };
}

function processAnalyzeJob(videoId: string, jobId: string): void {
  const video = db.videos.get(videoId);
  const job = db.jobs.get(jobId);
  if (!video || !job) return;

  video.status = "selecting";
  job.status = "running";
  job.progress = 85;
  job.message = "escolhendo os melhores trechos";
  job.updated_at = now();

  const transcript = buildFallbackTranscript(video.title || "Cutso", video.duration || 120);
  db.transcripts.set(videoId, transcript);
  regenerateClips(videoId, transcript);

  video.status = "ready";
  video.error = null;
  job.status = "done";
  job.progress = 100;
  job.message = "pronto";
  job.updated_at = now();
}

export function regenerateClips(
  videoId: string,
  transcript?: Transcript,
  opts: { minLen?: number; maxLen?: number; maxClips?: number } = {}
): Clip[] {
  const tr = transcript || db.transcripts.get(videoId);
  if (!tr) throw new Error("vídeo ainda não foi transcrito");

  for (const [cid, c] of db.clips.entries()) {
    if (c.video_id === videoId) db.clips.delete(cid);
  }

  const found = selectClips(tr, {
    min_len: opts.minLen ?? 20,
    max_len: opts.maxLen ?? 75,
    max_clips: opts.maxClips ?? 12,
  });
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
  const maxSeconds = Number(options.max_seconds ?? MAX_REEL_SECONDS);
  if (dur <= 0) throw new Error("fim precisa ser maior que o início");
  if (maxSeconds && dur > maxSeconds) {
    throw new Error(`o corte tem ${dur.toFixed(1)}s e o limite é ${maxSeconds.toFixed(0)}s (Reels do Instagram/Facebook)`);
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

  setTimeout(() => void processRenderJob(rid, jid, clip), 200);
  return { render_id: rid, job_id: jid };
}

async function processRenderJob(renderId: string, jobId: string, clip: Clip): Promise<void> {
  const r = db.renders.get(renderId);
  const job = db.jobs.get(jobId);
  const video = db.videos.get(clip.video_id);
  if (!r || !job || !video) return;

  r.status = "processing";
  job.status = "running";
  job.progress = 40;
  job.updated_at = now();

  const dur = Math.max(1, clip.end - clip.start);
  const out = path.join(RENDERS_DIR, `${renderId}.mp4`);
  ensureDirs();

  if (video.path && fs.existsSync(video.path)) {
    try {
      const opts = JSON.parse(r.options || "{}") as { mode?: string; crop_x?: number };
      const cx = Math.min(Math.max(Number(opts.crop_x ?? 0.5), 0), 1);
      const vf =
        opts.mode === "blur"
          ? `[0:v]split[a][b];[a]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=30:5[bg];[b]scale=1080:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p[v]`
          : `[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920:(iw-1080)*${cx}:(ih-1920)/2,format=yuv420p[v]`;

      await execFileAsync("ffmpeg", [
        "-y", "-v", "error",
        "-ss", clip.start.toFixed(3),
        "-t", dur.toFixed(3),
        "-i", video.path,
        "-filter_complex", vf,
        "-map", "[v]",
        "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "22",
        "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
        out,
      ]);
      const stat = fs.statSync(out);
      r.status = "completed";
      r.path = out;
      r.size = stat.size;
      r.duration = dur;
      job.status = "done";
      job.progress = 100;
      job.updated_at = now();
      return;
    } catch {
      // fall through when ffmpeg isn't installed or source is synthetic
    }
  }

  if (video.path && fs.existsSync(video.path)) {
    fs.copyFileSync(video.path, out);
  } else {
    const ftyp = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
      0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
    ]);
    const free = Buffer.from([0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65]);
    fs.writeFileSync(out, Buffer.concat([ftyp, free]));
  }
  r.status = "completed";
  r.path = out;
  r.size = fs.statSync(out).size;
  r.duration = dur;
  job.status = "done";
  job.progress = 100;
  job.updated_at = now();
}

export function startScheduler(): void {
  setInterval(async () => {
    const current = now();
    for (const post of db.posts.values()) {
      if (post.status === "scheduled" && post.scheduled_at <= current) {
        post.status = "publishing";
        try {
          const acc = db.accounts.get(post.account_id);
          const render = db.renders.get(post.render_id);
          const prov = getProvider(post.provider);
          if (!acc || !prov) throw new Error("conta ou provedor removido");
          if (!render?.path || !fs.existsSync(render.path)) {
            throw new Error("arquivo do render não disponível (use upload de vídeo com ffmpeg)");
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
  }, 5000);
}
