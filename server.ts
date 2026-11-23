import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import cookieParser from "cookie-parser";
import multer from "multer";
import * as auth from "./src/auth.js";
import { MAX_REEL_SECONDS, PORT, PUBLIC_URL, UPLOADS_DIR, ensureDirs } from "./src/config.js";
import { describeProviders, getProvider } from "./src/providers.js";
import * as services from "./src/services.js";
import { db, newId, now, type Clip, type Render, type Video } from "./src/store.js";

ensureDirs();
services.startScheduler();

const app = express();
app.set("trust proxy", 1);
app.use(express.json());
app.use(cookieParser());

const upload = multer({ dest: UPLOADS_DIR });

interface AuthedRequest extends Request {
  uid?: number;
}

function currentUser(req: AuthedRequest, res: Response, next: NextFunction): void {
  const token = req.cookies?.[auth.COOKIE] as string | undefined;
  const uid = auth.readToken(token);
  if (uid === null) {
    res.status(401).json({ detail: "faça login" });
    return;
  }
  req.uid = uid;
  next();
}

function ownVideo(videoId: string, uid: number): Video {
  const v = db.videos.get(videoId);
  if (!v || v.user_id !== uid) {
    const err = new Error("vídeo não encontrado") as Error & { status?: number };
    err.status = 404;
    throw err;
  }
  return v;
}

function ownClip(clipId: string, uid: number): Clip {
  const c = db.clips.get(clipId);
  if (!c) {
    const err = new Error("corte não encontrado") as Error & { status?: number };
    err.status = 404;
    throw err;
  }
  ownVideo(c.video_id, uid);
  return c;
}

function ownRender(renderId: string, uid: number): Render {
  const r = db.renders.get(renderId);
  if (!r) {
    const err = new Error("render não encontrado") as Error & { status?: number };
    err.status = 404;
    throw err;
  }
  ownClip(r.clip_id, uid);
  return r;
}

function setSessionCookie(req: Request, res: Response, uid: number): void {
  const isHttps =
    req.secure ||
    req.headers["x-forwarded-proto"] === "https" ||
    PUBLIC_URL.startsWith("https");
  res.cookie(auth.COOKIE, auth.makeToken(uid), {
    maxAge: auth.MAX_AGE * 1000,
    httpOnly: true,
    sameSite: isHttps ? "none" : "lax",
    secure: isHttps,
  });
}

// ---------- auth ----------

app.get("/api/config", (_req, res) => {
  res.json({
    registration_open: auth.registrationOpen(),
    max_reel_seconds: MAX_REEL_SECONDS,
  });
});

app.post("/api/auth/register", (req, res) => {
  try {
    const email = String(req.body?.email || "");
    const password = String(req.body?.password || "");
    const uid = auth.register(email, password);
    setSessionCookie(req, res, uid);
    res.json({ id: uid, email: email.trim().toLowerCase() });
  } catch (err) {
    const e = err as Error & { status?: number };
    res.status(e.status || 400).json({ detail: e.message });
  }
});

app.post("/api/auth/login", (req, res) => {
  const email = String(req.body?.email || "");
  const password = String(req.body?.password || "");
  const uid = auth.login(email, password);
  if (uid === null) {
    res.status(401).json({ detail: "e-mail ou senha incorretos" });
    return;
  }
  setSessionCookie(req, res, uid);
  res.json({ id: uid, email: email.trim().toLowerCase() });
});

app.post("/api/auth/logout", (_req, res) => {
  res.clearCookie(auth.COOKIE);
  res.json({ ok: true });
});

app.get("/api/me", currentUser, (req: AuthedRequest, res) => {
  const u = db.users.get(req.uid!);
  res.json(u ? { id: u.id, email: u.email } : {});
});

// ---------- vídeos ----------

app.post("/api/videos", currentUser, (req: AuthedRequest, res) => {
  const url = String(req.body?.url || "").trim();
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    res.status(400).json({ detail: "informe um link http(s)" });
    return;
  }
  res.json(services.addVideoUrl(url, req.uid!));
});

app.post("/api/videos/upload", currentUser, upload.single("file"), async (req: AuthedRequest, res) => {
  if (!req.file) {
    res.status(400).json({ detail: "arquivo ausente" });
    return;
  }
  try {
    const title = path.parse(req.file.originalname || "video").name;
    const out = await services.addVideoFile(req.file.path, title, req.uid!);
    res.json(out);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "falha no upload" });
  } finally {
    fs.rmSync(req.file.path, { force: true });
  }
});

app.get("/api/videos", currentUser, (req: AuthedRequest, res) => {
  const vs = [...db.videos.values()]
    .filter((v) => v.user_id === req.uid)
    .sort((a, b) => b.created_at - a.created_at)
    .map((v) => {
      const clipsCount = [...db.clips.values()].filter((c) => c.video_id === v.id).length;
      const latestJob = [...db.jobs.values()]
        .filter((j) => j.kind === "analyze" && j.payload.includes(v.id))
        .sort((a, b) => b.created_at - a.created_at)[0];
      return {
        ...v,
        clips_count: clipsCount,
        progress: latestJob?.progress ?? null,
        message: latestJob?.message ?? null,
      };
    });
  res.json(vs);
});

app.get("/api/videos/:videoId", currentUser, (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  res.json({
    ...v,
    clips: services.listClips(v.id),
  });
});

app.get("/api/videos/:videoId/source", currentUser, (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  if (!v.path || !fs.existsSync(v.path)) {
    res.status(404).json({ detail: "arquivo indisponível" });
    return;
  }
  res.sendFile(path.resolve(v.path));
});

app.post("/api/videos/:videoId/reanalyze", currentUser, (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  const minLen = Number(req.query.min_len ?? 20);
  const maxLen = Number(req.query.max_len ?? 75);
  const maxClips = Number(req.query.max_clips ?? 12);
  res.json(services.regenerateClips(v.id, undefined, { minLen, maxLen, maxClips }));
});

app.delete("/api/videos/:videoId", currentUser, (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  for (const c of services.listClips(v.id)) {
    for (const r of db.renders.values()) {
      if (r.clip_id === c.id) {
        if (r.path) fs.rmSync(r.path, { force: true });
        db.renders.delete(r.id);
      }
    }
    db.clips.delete(c.id);
  }
  db.videos.delete(v.id);
  db.transcripts.delete(v.id);
  res.json({ ok: true });
});

// ---------- cortes e renders ----------

app.patch("/api/clips/:clipId", currentUser, (req: AuthedRequest, res) => {
  const c = ownClip(String(req.params.clipId), req.uid!);
  const body = req.body || {};
  const start = body.start !== undefined ? Number(body.start) : c.start;
  const end = body.end !== undefined ? Number(body.end) : c.end;
  if (end <= start) {
    res.status(400).json({ detail: "o fim precisa ser maior que o início" });
    return;
  }
  if (typeof body.title === "string") c.title = body.title;
  if (typeof body.description === "string") c.description = body.description;
  if (typeof body.hashtags === "string") c.hashtags = body.hashtags;
  c.start = start;
  c.end = end;
  res.json(c);
});

app.post("/api/clips/:clipId/render", currentUser, (req: AuthedRequest, res) => {
  const c = ownClip(String(req.params.clipId), req.uid!);
  try {
    res.json(services.startRender(c.id, req.uid!, req.body || {}));
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "erro ao renderizar" });
  }
});

app.get("/api/clips/:clipId/renders", currentUser, (req: AuthedRequest, res) => {
  const c = ownClip(String(req.params.clipId), req.uid!);
  const rs = [...db.renders.values()]
    .filter((r) => r.clip_id === c.id)
    .sort((a, b) => b.created_at - a.created_at);
  res.json(rs);
});

app.get("/api/renders/:renderId/file", currentUser, (req: AuthedRequest, res) => {
  const r = ownRender(String(req.params.renderId), req.uid!);
  if (r.status !== "completed" || !r.path || !fs.existsSync(r.path)) {
    res.status(404).json({ detail: "render ainda não está pronto" });
    return;
  }
  const c = db.clips.get(r.clip_id);
  const name = ((c?.title || "corte").replace(/\//g, "-").slice(0, 60)) + ".mp4";
  if (req.query.download === "true") {
    res.download(path.resolve(r.path), name);
    return;
  }
  res.type("video/mp4").sendFile(path.resolve(r.path));
});

app.get("/api/jobs/:jobId", currentUser, (req: AuthedRequest, res) => {
  const j = db.jobs.get(String(req.params.jobId));
  if (!j || j.user_id !== req.uid) {
    res.status(404).json({ detail: "tarefa não encontrada" });
    return;
  }
  res.json(j);
});

// ---------- contas e agendamento ----------

app.get("/api/providers", (_req, res) => {
  res.json(describeProviders());
});

app.get("/api/accounts", currentUser, (req: AuthedRequest, res) => {
  const rows = [...db.accounts.values()]
    .filter((a) => a.user_id === req.uid)
    .map(({ id, provider, network, label, created_at }) => ({
      id,
      provider,
      network,
      label,
      created_at,
    }));
  res.json(rows);
});

app.post("/api/accounts", currentUser, (req: AuthedRequest, res) => {
  const { provider, network, label, credentials } = req.body || {};
  const p = getProvider(String(provider || ""));
  if (!p) {
    res.status(400).json({ detail: "provedor desconhecido" });
    return;
  }
  try {
    p.validateCredentials((credentials || {}) as Record<string, unknown>);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "credenciais inválidas" });
    return;
  }
  const aid = newId();
  db.accounts.set(aid, {
    id: aid,
    user_id: req.uid!,
    provider: p.id,
    network: network ? String(network) : null,
    label: String(label || p.name),
    credentials: JSON.stringify(credentials || {}),
    created_at: now(),
  });
  res.json({ id: aid });
});

app.delete("/api/accounts/:accountId", currentUser, (req: AuthedRequest, res) => {
  const acc = db.accounts.get(String(req.params.accountId));
  if (acc && acc.user_id === req.uid) {
    db.accounts.delete(acc.id);
  }
  res.json({ ok: true });
});

app.post("/api/posts", currentUser, (req: AuthedRequest, res) => {
  const { render_id, account_id, title, description, scheduled_at } = req.body || {};
  const r = ownRender(String(render_id || ""), req.uid!);
  if (r.status !== "completed") {
    res.status(400).json({ detail: "renderize o corte antes de agendar" });
    return;
  }
  const acc = db.accounts.get(String(account_id || ""));
  if (!acc || acc.user_id !== req.uid) {
    res.status(404).json({ detail: "conta não encontrada" });
    return;
  }
  const when = typeof scheduled_at === "number" && !Number.isNaN(scheduled_at) ? scheduled_at : now();
  const pid = newId();
  db.posts.set(pid, {
    id: pid,
    user_id: req.uid!,
    render_id: r.id,
    account_id: acc.id,
    provider: acc.provider,
    network: acc.network || "",
    title: String(title || ""),
    description: String(description || ""),
    scheduled_at: when,
    status: "scheduled",
    result: null,
    error: null,
    created_at: now(),
  });
  res.json({ id: pid, scheduled_at: when });
});

app.get("/api/posts", currentUser, (req: AuthedRequest, res) => {
  const ps = [...db.posts.values()]
    .filter((p) => p.user_id === req.uid)
    .sort((a, b) => b.scheduled_at - a.scheduled_at);
  res.json(ps);
});

app.delete("/api/posts/:postId", currentUser, (req: AuthedRequest, res) => {
  const p = db.posts.get(String(req.params.postId));
  if (p && p.user_id === req.uid && p.status === "scheduled") {
    p.status = "cancelled";
  }
  res.json({ ok: true });
});

app.get(/^\/public\/render\/([^/]+)\.mp4$/, (req, res) => {
  const rid = auth.readPublicToken(String(req.params[0] || ""));
  const r = rid ? db.renders.get(rid) : undefined;
  if (!r || !r.path || !fs.existsSync(r.path)) {
    res.status(404).end();
    return;
  }
  res.type("video/mp4").sendFile(path.resolve(r.path));
});

// Error handler for helper throws (e.g. ownVideo/ownClip 404)
app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.status || 500).json({ detail: err.message || "erro interno" });
});

// Static frontend
app.use(express.static(path.join(process.cwd(), "public")));

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Cutso listening on http://0.0.0.0:${PORT}`);
});
