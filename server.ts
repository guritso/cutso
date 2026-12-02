import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import cookieParser from "cookie-parser";
import multer from "multer";
import * as auth from "./src/auth.js";
import {
  deleteServerDefaultAiConfig,
  deleteUserAiConfig,
  getAdminDefaultAiPublicInfo,
  getUserAiPublicInfo,
  isAiConfigured,
  saveServerDefaultAiConfig,
  saveUserAiConfig,
  testServerDefaultAiConfig,
  testUserAiConfig,
} from "./src/ai.js";
import { COOKIES_FILE, HAS_EXPLICIT_PUBLIC_URL, MAX_UPLOAD_BYTES, PORT, RENDERS_DIR, TRUST_PROXY, UPLOADS_DIR, VIDEOS_DIR, ensureDirs } from "./src/config.js";
import { SlidingWindowRateLimiter, getClientIp } from "./src/rateLimit.js";
import {
  checkPotProvider,
  addCookieEntry,
  listCookieEntries,
  removeCookieEntry,
  deleteServerCookies,
  deleteUserCookies,
  getServerCookiesInfo,
  getYouTubeAccessInfo,
  saveServerCookies,
  saveUserCookies,
  updatePlatformCookies,
} from "./src/cookies.js";
import { renderErrorPage, wantsHtmlError } from "./src/errorPage.js";
import {
  createMcpToken,
  disconnectMcpSession,
  listMcpSessions,
  listMcpTokens,
  mountMcpRoutes,
  revokeMcpToken,
} from "./src/mcp.js";
import {
  approveOAuthAuthorization,
  denyOAuthAuthorization,
  mountOAuthRoutes,
  validateAuthorizeRequest,
} from "./src/oauth.js";
import { getOAuthRegistrationPolicy, saveOAuthRegistrationPolicy } from "./src/oauthPolicy.js";
import { describeProviders, getProvider, resolvePostChannels } from "./src/providers.js";
import { PostUpdateError, updateScheduledPosts } from "./src/posts.js";
import { log } from "./src/log.js";
import {
  hasCredentialEncryptionKey,
  hasPersistentSecretKey,
  migratePlaintextCredentialsAtRest,
  parseAccountCredentials,
  serializeAccountCredentials,
} from "./src/secrets.js";
import * as services from "./src/services.js";
import {
  SocialOAuthError,
  completeSocialOAuthCallback,
  deleteAdminSocialAppConfig,
  getAdminSocialAppsInfo,
  isSocialOAuthProvider,
  renderSocialOAuthCallbackHtml,
  saveAdminSocialAppConfig,
  startSocialOAuth,
} from "./src/socialOAuth.js";
import { hasWhisper, whisperInfo } from "./src/transcribe.js";
import { db, findOwnedClip, findOwnedRender, getAdminUsersPage, loadStore, newId, now, recordRenderDownload, transaction, type Account, type Clip, type Post, type Render, type User, type Video } from "./src/store.js";

ensureDirs();
loadStore();
migratePlaintextCredentialsAtRest();
if (!hasPersistentSecretKey()) {
  log.warn(
    "security",
    "CUTSO_SECRET_KEY is not set; using an ephemeral session/signature secret generated for this process. Set a strong persistent CUTSO_SECRET_KEY in production to keep sessions valid across restarts."
  );
}
if (!hasCredentialEncryptionKey()) {
  log.warn(
    "security",
    "No persistent encryption key configured (CUTSO_ENCRYPTION_KEY or CUTSO_SECRET_KEY); stored provider credentials, AI API keys, and cookies remain unencrypted at rest."
  );
}

const app = express();
app.set("trust proxy", TRUST_PROXY);
app.disable("x-powered-by");
app.set("json escape", true);

const rawFrameAncestors = (process.env.CUTSO_FRAME_ANCESTORS ?? "").trim();
let framePolicy: string;
let xFrameOptions: string | null = null;

if (!rawFrameAncestors) {
  framePolicy = "*";
} else if (rawFrameAncestors === "none" || rawFrameAncestors === "'none'") {
  framePolicy = "'none'";
  xFrameOptions = "DENY";
} else {
  const frameAncestors = new Set(["'self'"]);
  if (rawFrameAncestors !== "self" && rawFrameAncestors !== "'self'") {
    for (const value of rawFrameAncestors.split(",")) {
      try {
        const origin = new URL(value.trim());
        if (
          origin.protocol === "https:" &&
          /^[a-z0-9.-]+$/.test(origin.hostname) &&
          origin.pathname === "/" &&
          !origin.search &&
          !origin.hash &&
          !origin.username &&
          !origin.password
        ) {
          frameAncestors.add(origin.origin);
        }
      } catch {
        // Only valid, explicit HTTPS origins can embed the workspace.
      }
    }
  }
  framePolicy = [...frameAncestors].join(" ");
  xFrameOptions = "SAMEORIGIN";
}

const contentSecurityPolicy = [
  "default-src 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' https: data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "form-action 'self'",
  `frame-ancestors ${framePolicy}`,
].join("; ");

app.use((req, res, next) => {
  res.setHeader("Content-Security-Policy", contentSecurityPolicy);
  if (xFrameOptions) res.setHeader("X-Frame-Options", xFrameOptions);
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  next();
});
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());

app.use("/api", (req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
    next();
    return;
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    next();
    return;
  }
  if (req.headers["x-requested-with"]) {
    next();
    return;
  }
  const expectedHost = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  const origin = req.headers.origin;
  if (origin && expectedHost) {
    try {
      if (new URL(origin).host === expectedHost) {
        next();
        return;
      }
    } catch {
      // fall through
    }
  }
  if (!origin && !req.cookies?.[auth.COOKIE]) {
    next();
    return;
  }
  res.status(403).json({ detail: "request blocked by origin check" });
});

const upload = multer({
  dest: UPLOADS_DIR,
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
    fields: 10,
    fieldSize: 1024 * 1024,
  },
});

const registerLimiter = new SlidingWindowRateLimiter(15 * 60_000, 20);
const loginIpLimiter = new SlidingWindowRateLimiter(15 * 60_000, 40);
const loginAccountLimiter = new SlidingWindowRateLimiter(15 * 60_000, 10);
const passwordCheckLimiter = new SlidingWindowRateLimiter(15 * 60_000, 10);

function sendRateLimited(res: Response, retryAfterSeconds: number): void {
  res.setHeader("Retry-After", String(retryAfterSeconds));
  res.status(429).json({
    detail: "Too many attempts. Please try again later.",
    code: "rate_limited",
  });
}

interface AuthedRequest extends Request {
  uid?: number;
}

function noStore(res: Response): void {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("CDN-Cache-Control", "no-store");
  res.setHeader("Surrogate-Control", "no-store");
  res.setHeader("Vary", "Cookie, Authorization");
}

function currentUser(req: AuthedRequest, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  const bearerToken =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : undefined;
  const allowQueryToken = req.method === "GET" || req.method === "HEAD";
  const queryToken = allowQueryToken && typeof req.query.token === "string" ? req.query.token : undefined;
  const cookieToken = req.cookies?.[auth.COOKIE] as string | undefined;
  const token = bearerToken || queryToken || cookieToken;
  const uid = auth.readToken(token);
  if (uid === null) {
    noStore(res);
    res.status(401).json({ detail: "please sign in" });
    return;
  }
  req.uid = uid;
  next();
}

function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction): void {
  if (!req.uid || !auth.isAdmin(req.uid)) {
    noStore(res);
    res.status(403).json({ detail: "admin access required" });
    return;
  }
  next();
}

function ownVideo(videoId: string, uid: number): Video {
  const v = db.videos.get(videoId);
  if (!v || v.user_id !== uid) {
    const err = new Error("video not found") as Error & { status?: number };
    err.status = 404;
    throw err;
  }
  return v;
}

function ownClip(clipId: string, uid: number): Clip {
  const c = findOwnedClip(clipId, uid);
  if (!c) {
    const err = new Error("clip not found") as Error & { status?: number };
    err.status = 404;
    throw err;
  }
  return c;
}

function ownRender(renderId: string, uid: number): Render {
  const r = findOwnedRender(renderId, uid);
  if (!r) {
    const err = new Error("render not found") as Error & { status?: number };
    err.status = 404;
    throw err;
  }
  return r;
}

function isHttpsRequest(req: Request): boolean {
  const xfProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return (
    req.secure ||
    xfProto === "https" ||
    String(req.headers.origin || "").startsWith("https://") ||
    String(req.headers.referer || "").startsWith("https://") ||
    auth.getRequestOrigin(req).startsWith("https://")
  );
}

function resolveSocialOAuthOrigin(req: Request): string {
  const origin = auth.getRequestOrigin(req);
  if (!HAS_EXPLICIT_PUBLIC_URL && process.env.APP_URL) {
    try {
      const parsed = new URL(origin);
      if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
        const appUrl = new URL(process.env.APP_URL);
        if (appUrl.protocol === "https:" || appUrl.protocol === "http:") {
          return appUrl.origin;
        }
      }
    } catch {
      // Fall back to request origin when APP_URL is absent or malformed.
    }
  }
  return origin;
}

function isEmbeddedRequest(req: Request): boolean {
  if (req.body && typeof req.body === "object" && (req.body as { in_iframe?: unknown }).in_iframe === true) {
    return true;
  }
  if (req.headers["x-cutso-embed"] === "1") return true;
  if (req.headers["sec-fetch-site"] === "cross-site") return true;
  return false;
}

function sessionCookieOptions(req: Request): express.CookieOptions {
  const isHttps = isHttpsRequest(req);
  const isEmbed = isEmbeddedRequest(req);
  if (isHttps && isEmbed) {
    return {
      maxAge: auth.MAX_AGE * 1000,
      httpOnly: true,
      sameSite: "none",
      secure: true,
      partitioned: true,
    } as express.CookieOptions;
  }
  return {
    maxAge: auth.MAX_AGE * 1000,
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
  };
}

function clearSessionCookieVariants(res: Response, variants: express.CookieOptions[]): void {
  for (const opts of variants) {
    res.clearCookie(auth.COOKIE, { path: "/", ...opts });
  }
}

function clearSessionCookies(res: Response): void {
  clearSessionCookieVariants(res, [
    { httpOnly: true, sameSite: "lax", secure: false },
    { httpOnly: true, sameSite: "lax", secure: true },
    { httpOnly: true, sameSite: "none", secure: true },
    { httpOnly: true, sameSite: "none", secure: true, partitioned: true } as express.CookieOptions,
  ]);
}

function extractCookieValues(cookieHeader: string | undefined, name: string): string[] {
  if (!cookieHeader) return [];
  const out: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k !== name) continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) continue;
    try {
      out.push(decodeURIComponent(raw));
    } catch {
      out.push(raw);
    }
  }
  return out;
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const opts = sessionCookieOptions(req);
  if ((opts as { partitioned?: boolean }).partitioned) {
    clearSessionCookieVariants(res, [
      { httpOnly: true, sameSite: "lax", secure: false },
      { httpOnly: true, sameSite: "lax", secure: true },
    ]);
  } else {
    clearSessionCookieVariants(res, [
      { httpOnly: true, sameSite: "none", secure: true },
      { httpOnly: true, sameSite: "none", secure: true, partitioned: true } as express.CookieOptions,
    ]);
  }
  res.cookie(auth.COOKIE, token, opts);
}

// ---------- auth ----------

app.get("/api/config", async (req, res) => {
  noStore(res);
  const authHeader = req.headers.authorization;
  const bearerToken =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : undefined;
  const cookieToken = req.cookies?.[auth.COOKIE] as string | undefined;
  const uid = auth.readToken(bearerToken || cookieToken);
  const config = {
    registration_open: auth.registrationOpen(),
    maintenance_mode: services.isMaintenanceMode(),
  };
  if (uid === null) {
    res.json(config);
    return;
  }
  const youtube = await getYouTubeAccessInfo(uid);
  res.json({
    ...config,
    ai_configured: isAiConfigured(uid),
    youtube_ready: youtube.youtube_configured,
  });
});

app.get("/api/system/status", currentUser, requireAdmin, (_req: AuthedRequest, res) => {
  noStore(res);
  res.json(services.getSystemStatus());
});

app.post("/api/system/maintenance", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  if (typeof req.body?.enabled !== "boolean") {
    res.status(400).json({ detail: "enabled must be a boolean" });
    return;
  }
  services.setMaintenanceMode(req.body.enabled);
  res.json(services.getSystemStatus());
});

app.post("/api/auth/register", (req, res) => {
  noStore(res);
  const rate = registerLimiter.consume(getClientIp(req));
  if (!rate.allowed) {
    sendRateLimited(res, rate.retryAfterSeconds);
    return;
  }
  try {
    const email = String(req.body?.email || "");
    const password = String(req.body?.password || "");
    const { uid, token } = transaction(() => {
      const uid = auth.register(email, password);
      return { uid, token: auth.makeToken(uid) };
    });
    setSessionCookie(req, res, token);
    res.json({
      id: uid,
      email: email.trim().toLowerCase(),
      role: auth.getUserRole(uid),
      token,
    });
  } catch (err) {
    const e = err as Error & { status?: number };
    res.status(e.status || 400).json({ detail: e.message });
  }
});

app.post("/api/auth/login", (req, res) => {
  noStore(res);
  const ip = getClientIp(req);
  const ipRate = loginIpLimiter.consume(ip);
  if (!ipRate.allowed) {
    sendRateLimited(res, ipRate.retryAfterSeconds);
    return;
  }
  const email = String(req.body?.email || "");
  const password = String(req.body?.password || "");
  const accountKey = `${ip}:${email.trim().toLowerCase()}`;
  const acctRate = loginAccountLimiter.check(accountKey);
  if (!acctRate.allowed) {
    sendRateLimited(res, acctRate.retryAfterSeconds);
    return;
  }
  const uid = auth.login(email, password);
  if (uid === null) {
    loginAccountLimiter.recordFailure(accountKey);
    res.status(401).json({ detail: "incorrect email or password" });
    return;
  }
  loginAccountLimiter.reset(accountKey);
  const token = auth.makeToken(uid);
  setSessionCookie(req, res, token);
  res.json({
    id: uid,
    email: email.trim().toLowerCase(),
    display_name: db.users.get(uid)?.display_name ?? "",
    role: auth.getUserRole(uid),
    token,
  });
});

app.post("/api/auth/logout", (req, res) => {
  noStore(res);
  const authHeader = req.headers.authorization;
  const bearerToken =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : undefined;
  const cookieToken = req.cookies?.[auth.COOKIE] as string | undefined;
  const headerTokens = extractCookieValues(req.headers.cookie, auth.COOKIE);
  const toRevoke = new Set<string>();
  if (bearerToken) toRevoke.add(bearerToken);
  if (cookieToken) toRevoke.add(cookieToken);
  for (const t of headerTokens) toRevoke.add(t);
  for (const t of toRevoke) auth.revokeToken(t);

  clearSessionCookies(res);
  res.json({ ok: true });
});

app.get("/api/me", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  const u = db.users.get(req.uid!);
  res.json(u ? { id: u.id, email: u.email, display_name: u.display_name ?? "", role: auth.getUserRole(u.id) } : {});
});

function publicProfile(user: User) {
  return {
    id: user.id,
    display_name: user.display_name ?? "",
    email: user.email,
    role: auth.getUserRole(user.id),
    created_at: user.created_at,
  };
}

app.get("/api/profile", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  res.json(publicProfile(db.users.get(req.uid!)!));
});

app.patch("/api/profile", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  const body = req.body ?? {};
  const changingCredentials = body.email !== undefined || body.new_password !== undefined;
  const rateKey = `user:${req.uid!}`;
  if (changingCredentials) {
    const rate = passwordCheckLimiter.check(rateKey);
    if (!rate.allowed) {
      sendRateLimited(res, rate.retryAfterSeconds);
      return;
    }
  }
  try {
    const { user, token } = auth.updateProfile(req.uid!, body);
    if (changingCredentials) passwordCheckLimiter.reset(rateKey);
    if (token) setSessionCookie(req, res, token);
    res.json({ ...publicProfile(user), ...(token ? { token } : {}) });
  } catch (error) {
    if (error instanceof auth.AuthError) {
      if (error.code === "profile_incorrect_password") {
        passwordCheckLimiter.recordFailure(rateKey);
      }
      res.status(error.status).json({ detail: error.message, code: error.code });
      return;
    }
    res.status(500).json({ detail: "Could not update your profile.", code: "profile_update_failed" });
  }
});

app.delete("/api/profile", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  const rateKey = `user:${req.uid!}`;
  const rate = passwordCheckLimiter.check(rateKey);
  if (!rate.allowed) {
    sendRateLimited(res, rate.retryAfterSeconds);
    return;
  }
  try {
    transaction(() => {
      const user = db.users.get(req.uid!)!;
      const password = req.body?.current_password;
      if (
        typeof password !== "string" ||
        password.length === 0 ||
        password.length > 256 ||
        !auth.verifyPassword(password, user.password_hash)
      ) {
        passwordCheckLimiter.recordFailure(rateKey);
        throw new auth.AuthError(403, "The current password is incorrect.", "profile_incorrect_password");
      }
      passwordCheckLimiter.reset(rateKey);
      deleteUserAccount(user.id);
    });
    clearSessionCookies(res);
    res.json({ ok: true });
  } catch (error) {
    if (error instanceof auth.AuthError) {
      res.status(error.status).json({ detail: error.message, code: error.code });
      return;
    }
    res.status(500).json({ detail: "Could not delete your account.", code: "profile_delete_failed" });
  }
});

// ---------- videos ----------

app.get("/api/videos/thumb-proxy", currentUser, async (req: AuthedRequest, res) => {
  const token = String(req.query.t || "");
  const verified = services.verifyThumbnailProxyToken(token);
  if (!verified) {
    res.status(400).end();
    return;
  }
  const img = await services.fetchSafeImageBuffer(verified.url, verified.referer || undefined);
  if (!img) {
    res.status(404).end();
    return;
  }
  res.setHeader("Cache-Control", "private, max-age=300");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; sandbox");
  res.type(img.contentType).send(img.buf);
});

app.post("/api/videos/probe", currentUser, async (req: AuthedRequest, res) => {
  const url = String(req.body?.url || "").trim();
  try {
    services.assertValidVideoCandidateUrl(url);
    const existing = services.findDownloadedVideo(url, req.uid!, req.body?.options?.caption_language, req.body?.options?.force_whisper === true);
    if (existing) {
      res.json({ video_id: existing.id, reused: true });
      return;
    }
    const meta = await services.probeUrlMetadata(url, req.uid);
    res.json(meta);
  } catch (err) {
    const status = err instanceof services.UnsupportedVideoUrlError ? err.status : 400;
    res.status(status).json({ detail: err instanceof Error ? err.message : "invalid URL" });
  }
});

app.post("/api/videos", currentUser, async (req: AuthedRequest, res) => {
  const url = String(req.body?.url || "").trim();
  const options = (req.body?.options && typeof req.body.options === "object") ? req.body.options : {};
  const rawMeta = (req.body?.meta && typeof req.body.meta === "object") ? req.body.meta : undefined;
  try {
    services.assertValidVideoCandidateUrl(url);
    const { caption_language, force_whisper } = services.validateAndSanitizeAnalysisOptions(options);
    let existing = services.findDownloadedVideo(url, req.uid!, caption_language, force_whisper);
    const verifiedMeta = existing ? undefined : await services.ensureSupportedVideoUrl(url, req.uid!, rawMeta);
    existing ??= services.findDownloadedVideo(url, req.uid!, caption_language, force_whisper);
    if (existing) {
      res.json({ video_id: existing.id, job_id: services.findLatestVideoJob(existing.id)?.id ?? null, reused: true });
      return;
    }
    res.json(services.addVideoUrl(url, req.uid!, options, verifiedMeta));
  } catch (err) {
    const status = err instanceof services.MaintenanceModeError ? 503 : 400;
    res.status(status).json({ detail: err instanceof Error ? err.message : "invalid parameters" });
  }
});

app.post("/api/videos/upload", currentUser, upload.single("file"), async (req: AuthedRequest, res) => {
  if (!req.file) {
    res.status(400).json({ detail: "missing file" });
    return;
  }
  if (req.file.size <= 0) {
    fs.rmSync(req.file.path, { force: true });
    res.status(400).json({ detail: "uploaded file is empty" });
    return;
  }
  try {
    const title = path.parse(req.file.originalname || "video").name;
    let options = {};
    if (typeof req.body?.options === "string" && req.body.options.trim()) {
      try {
        options = JSON.parse(req.body.options);
      } catch {
        // ignore invalid options json
      }
    }
    const out = await services.addVideoFile(req.file.path, title, req.uid!, options);
    res.json(out);
  } catch (err) {
    const status = err instanceof services.MaintenanceModeError ? 503 : 400;
    res.status(status).json({ detail: err instanceof Error ? err.message : "upload failed" });
  } finally {
    fs.rmSync(req.file.path, { force: true });
  }
});

app.get("/api/videos", currentUser, (req: AuthedRequest, res) => {
  const admin = auth.isAdmin(req.uid!);
  const vs = db.videos.where("user_id", req.uid!)
    .sort((a, b) => b.created_at - a.created_at)
    .map((v) => {
      const clipsCount = db.clips.where("video_id", v.id).length;
      const latestJob = services.findLatestVideoJob(v.id);
      const safeVideo = services.sanitizeVideoForUser(v, admin, latestJob);
      const prog = services.getVideoProgressInfo(v, admin);
      return {
        ...safeVideo,
        analysis_engine: services.resolveAnalysisEngine(v),
        clips_count: clipsCount,
        progress: prog.progress,
        message: prog.message,
        estimated_remaining_seconds: prog.estimated_remaining_seconds,
        queue_position: prog.queue_position,
        queue_total: prog.queue_total,
        queue_stage: prog.queue_stage,
      };
    });
  res.json(vs);
});

app.get("/api/videos/:videoId", currentUser, (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  const admin = auth.isAdmin(req.uid!);
  const sort = req.query.sort === "chronological" ? "chronological" : "score";
  const latestJob = services.findLatestVideoJob(v.id);
  const safeVideo = services.sanitizeVideoForUser(v, admin, latestJob);
  const prog = services.getVideoProgressInfo(v, admin);
  const videoClips = services.listClips(v.id, sort);
  const hasRenders = videoClips.some((c) => db.renders.where("clip_id", c.id).length > 0);
  res.json({
    ...safeVideo,
    analysis_engine: services.resolveAnalysisEngine(v),
    has_renders: hasRenders,
    clips: videoClips,
    progress: prog.progress,
    message: prog.message,
    estimated_remaining_seconds: prog.estimated_remaining_seconds,
    queue_position: prog.queue_position,
    queue_total: prog.queue_total,
    queue_stage: prog.queue_stage,
    logs: admin
      ? (latestJob?.logs ?? v.logs ?? [])
      : services.buildGenericVideoLogs(v, latestJob),
  });
});

app.get("/api/videos/:videoId/thumb.jpg", currentUser, async (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  let thumbFile = v.thumbnail_path && fs.existsSync(v.thumbnail_path) ? path.resolve(v.thumbnail_path) : null;
  if (!thumbFile && v.thumbnail_url) {
    const vDir = path.join(VIDEOS_DIR, v.id);
    fs.mkdirSync(vDir, { recursive: true });
    const targetPath = path.join(vDir, "thumb.jpg");
    if (await services.downloadThumbnail(v.thumbnail_url, targetPath, v.source_url || undefined)) {
      v.thumbnail_path = targetPath;
      db.videos.update(v);
      thumbFile = path.resolve(targetPath);
    }
  }
  if (!thumbFile || !fs.existsSync(thumbFile)) {
    res.status(404).end();
    return;
  }
  try {
    const head = Buffer.alloc(12);
    const fd = fs.openSync(thumbFile, "r");
    try {
      fs.readSync(fd, head, 0, 12, 0);
    } finally {
      fs.closeSync(fd);
    }
    const ct =
      head.subarray(0, 4).toString("ascii") === "RIFF" && head.subarray(8, 12).toString("ascii") === "WEBP"
        ? "image/webp"
        : head[0] === 0x89 && head[1] === 0x50
          ? "image/png"
          : "image/jpeg";
    res.type(ct).sendFile(thumbFile);
  } catch {
    res.type("image/jpeg").sendFile(thumbFile);
  }
});

app.get("/api/videos/:videoId/source", currentUser, (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  if (!v.path || !fs.existsSync(v.path)) {
    res.status(404).json({ detail: "file unavailable" });
    return;
  }
  res.sendFile(path.resolve(v.path));
});

app.get("/api/videos/:videoId/transcript", currentUser, (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  const tr = db.transcripts.get(v.id) || { language: "und", duration: v.duration || 0, source: "none", segments: [] };
  if (!auth.isAdmin(req.uid!) && tr.source === "whisper") {
    res.json({ ...tr, source: "automatic" });
    return;
  }
  res.json(tr);
});

app.post("/api/videos/:videoId/transcribe", currentUser, (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  try {
    const language = typeof req.body?.language === "string" ? req.body.language : undefined;
    const force_whisper = req.body?.force_whisper;
    if (force_whisper !== undefined && typeof force_whisper !== "boolean") throw new Error("force_whisper must be a boolean");
    res.json(services.startTranscription(v.id, req.uid!, { language, force_whisper }));
  } catch (err) {
    const status = err instanceof services.MaintenanceModeError ? 503 : 400;
    res.status(status).json({ detail: err instanceof Error ? err.message : "transcription failed" });
  }
});

app.post("/api/videos/:videoId/skip-transcription", currentUser, (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  try {
    res.json(services.skipTranscription(v.id, req.uid!));
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "could not skip transcription" });
  }
});

app.put("/api/videos/:videoId/transcript", currentUser, (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  const replacements = Array.isArray(req.body?.replacements)
    ? (req.body.replacements as Array<{ find: string; replace: string }>)
    : null;
  if (replacements && replacements.length > 0) {
    const existing = db.transcripts.get(v.id);
    if (!existing || existing.segments.length === 0) {
      res.status(400).json({ detail: "transcript is empty; no words to replace" });
      return;
    }
    const patched = services.patchTranscriptSegments(existing, replacements);
    db.transcripts.set(v.id, patched.transcript);
    res.json(patched.transcript);
    return;
  }
  const text = String(req.body?.text || "");
  const tr = services.buildTranscriptFromPlainText(text, v.duration || 120);
  db.transcripts.set(v.id, tr);
  res.json(tr);
});

app.post("/api/videos/:videoId/reanalyze", currentUser, async (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  const body = (req.body && typeof req.body === "object") ? req.body : {};
  const min_len = Number(body.min_len ?? req.query.min_len ?? v.options.min_len ?? 20);
  const max_len = Number(body.max_len ?? req.query.max_len ?? v.options.max_len ?? 75);
  const max_clips = Number(body.max_clips ?? req.query.max_clips ?? v.options.max_clips ?? 12);
  const opts = {
    ...v.options,
    ...body,
    min_len,
    max_len,
    max_clips,
    save_as_draft: false,
  };
  try {
    services.assertAcceptingNewJobs();
    const out = await services.generateClipsForVideo(v.id, opts);
    const includeDetails = auth.isAdmin(req.uid!);
    res.json({
      clips: out.clips,
      engine: out.engine,
      ai_error: services.getAiGenerationError(out.ai_error, includeDetails),
      warning: includeDetails ? out.warning : services.sanitizeWarningForUser(out.warning),
    });
  } catch (err) {
    const status = err instanceof services.MaintenanceModeError ? 503 : 400;
    res.status(status).json({ detail: err instanceof Error ? err.message : "error generating clips" });
  }
});

app.post("/api/videos/:videoId/cancel", currentUser, (req: AuthedRequest, res) => {
  const id = String(req.params.videoId);
  if (!auth.isAdmin(req.uid!)) ownVideo(id, req.uid!);
  const expected = req.body?.job_id;
  if (!services.cancelQueueItem("video", id, auth.isAdmin(req.uid!),
    typeof expected === "string" || expected === null ? expected : undefined)) {
    res.status(409).json({ detail: "queue item is no longer cancellable" });
    return;
  }
  res.json({ ok: true });
});

app.delete("/api/videos/:videoId", currentUser, (req: AuthedRequest, res) => {
  const v = ownVideo(String(req.params.videoId), req.uid!);
  services.deleteVideoProject(v.id);
  res.json({ ok: true });
});

// ---------- clips and renders ----------

app.patch("/api/clips/:clipId", currentUser, (req: AuthedRequest, res) => {
  const c = ownClip(String(req.params.clipId), req.uid!);
  try {
    res.json(services.updateClip(c, (req.body || {}) as Record<string, unknown>));
  } catch (err) {
    const storageError = (err as NodeJS.ErrnoException)?.code?.startsWith("ERR_SQLITE");
    res.status(storageError ? 500 : 400).json({
      detail: storageError ? "Could not save the clip" : err instanceof Error ? err.message : "Invalid clip",
    });
  }
});

app.delete("/api/clips/:clipId", currentUser, (req: AuthedRequest, res) => {
  const c = ownClip(String(req.params.clipId), req.uid!);
  services.deleteClip(c.id);
  res.json({ ok: true });
});

app.post("/api/clips/:clipId/render", currentUser, (req: AuthedRequest, res) => {
  const c = ownClip(String(req.params.clipId), req.uid!);
  try {
    res.json(services.startRender(c.id, req.uid!, req.body || {}));
  } catch (err) {
    const status = err instanceof services.MaintenanceModeError ? 503 : 400;
    res.status(status).json({ detail: err instanceof Error ? err.message : "error rendering clip" });
  }
});

app.get("/api/clips/:clipId/renders", currentUser, (req: AuthedRequest, res) => {
  const c = ownClip(String(req.params.clipId), req.uid!);
  const admin = auth.isAdmin(req.uid!);
  const rs = [...db.renders.values()]
    .filter((r) => r.clip_id === c.id)
    .sort((a, b) => b.created_at - a.created_at)
    .map((r) => services.sanitizeRenderForUser(r, admin));
  res.json(rs);
});

app.get("/api/renders", currentUser, (req: AuthedRequest, res) => {
  const admin = auth.isAdmin(req.uid!);
  const usedOnly = req.query.scope === "used";
  const postedRenderIds = usedOnly
    ? new Set(db.posts.where("user_id", req.uid!)
      .filter((post) => post.status === "published" || post.status === "scheduled")
      .map((post) => post.render_id))
    : new Set<string>();
  const rows = [...db.renders.values()]
    .map((r) => {
      if (usedOnly && (r.status !== "completed" || (!r.downloaded_at && !postedRenderIds.has(r.id)))) return null;
      const clip = db.clips.get(r.clip_id);
      const video = clip ? db.videos.get(clip.video_id) : undefined;
      if (!clip || !video || video.user_id !== req.uid) return null;
      return {
        ...services.sanitizeRenderForUser(r, admin),
        clip_title: clip.title,
        video_id: video.id,
        video_title: video.title,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.created_at - a.created_at);
  res.json(rows);
});

app.get("/api/renders/:renderId/file", currentUser, (req: AuthedRequest, res, next) => {
  const r = ownRender(String(req.params.renderId), req.uid!);
  if (r.status !== "completed" || !r.path || !fs.existsSync(r.path)) {
    res.status(404).json({ detail: "render is not ready yet" });
    return;
  }
  const c = db.clips.get(r.clip_id);
  const name = ((c?.title || "clip").replace(/\//g, "-").slice(0, 60)) + ".mp4";
  if (req.query.download === "true") {
    res.download(path.resolve(r.path), name, (error) => {
      if (error) return next(error);
      if (req.method !== "GET" || ![200, 206].includes(res.statusCode) || r.downloaded_at) return;
      try {
        recordRenderDownload(r.id);
      } catch (error) {
        console.error("Could not record render download", error);
      }
    });
    return;
  }
  res.type("video/mp4").sendFile(path.resolve(r.path));
});

app.post("/api/renders/:renderId/cancel", currentUser, (req: AuthedRequest, res) => {
  const id = String(req.params.renderId);
  if (!auth.isAdmin(req.uid!)) ownRender(id, req.uid!);
  const expected = req.body?.job_id;
  if (!services.cancelQueueItem("render", id, auth.isAdmin(req.uid!),
    typeof expected === "string" || expected === null ? expected : undefined)) {
    res.status(409).json({ detail: "queue item is no longer cancellable" });
    return;
  }
  res.json({ ok: true });
});

app.delete("/api/renders/:renderId", currentUser, (req: AuthedRequest, res) => {
  const r = ownRender(String(req.params.renderId), req.uid!);
  services.deleteRender(r.id);
  res.json({ ok: true });
});

app.get("/api/jobs/:jobId", currentUser, (req: AuthedRequest, res) => {
  const j = db.jobs.get(String(req.params.jobId));
  if (!j || j.user_id !== req.uid) {
    res.status(404).json({ detail: "job not found" });
    return;
  }
  const admin = auth.isAdmin(req.uid!);
  const snap = services.getJobSnapshot(j.id, req.uid!, auth.getRequestOrigin(req), admin);
  if (!admin) {
    res.json({
      id: j.id,
      kind: j.kind,
      user_id: j.user_id,
      ...snap,
    });
    return;
  }
  res.json({ ...j, ...snap });
});

// ---------- accounts and scheduling ----------

app.get("/api/providers", currentUser, (_req, res) => {
  noStore(res);
  res.json(describeProviders());
});

app.get("/api/accounts", currentUser, (req: AuthedRequest, res) => {
  const rows = db.accounts.where("user_id", req.uid!)
    .map(({ id, provider, network, label, channels, created_at }) => ({
      id,
      provider,
      network,
      label,
      channels: channels || [],
      created_at,
    }));
  res.json(rows);
});

app.post("/api/accounts", currentUser, async (req: AuthedRequest, res) => {
  noStore(res);
  const { provider, network, label, credentials } = req.body || {};
  const p = getProvider(String(provider || ""));
  if (!p) {
    res.status(400).json({ detail: "unknown provider" });
    return;
  }
  if (p.kind === "internal") {
    res.status(400).json({
      code: "social_oauth_required",
      detail: "Connect this social network using OAuth.",
    });
    return;
  }
  const rawCreds =
    credentials && typeof credentials === "object" && !Array.isArray(credentials)
      ? (credentials as Record<string, unknown>)
      : {};
  const allowedKeys = new Set([...p.fields.map((f) => f.key), "privacy", "integration_id"]);
  const credsObj: Record<string, string> = {};
  for (const key of allowedKeys) {
    if (typeof rawCreds[key] === "string") {
      credsObj[key] = rawCreds[key].trim().slice(0, 4096);
    }
  }
  try {
    p.validateCredentials(credsObj);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "invalid credentials" });
    return;
  }

  let syncedChannels: Account["channels"];
  let resolvedNetwork = network ? String(network).trim().slice(0, 200) : null;
  if (p.syncChannels) {
    try {
      syncedChannels = await p.syncChannels(credsObj);
      resolvedNetwork = [...new Set(syncedChannels.map((c) => c.identifier))].join(", ");
    } catch (err) {
      res.status(400).json({
        detail: err instanceof Error ? err.message : "could not sync channels",
      });
      return;
    }
  }

  const aid = newId();
  db.accounts.set(aid, {
    id: aid,
    user_id: req.uid!,
    provider: p.id,
    network: resolvedNetwork,
    label: String(label || "").trim().slice(0, 120) || (p.id === "postiz" ? "Postiz" : p.name),
    credentials: serializeAccountCredentials(credsObj),
    channels: syncedChannels,
    created_at: now(),
  });
  res.json({ id: aid, channels: syncedChannels || [] });
});

app.post("/api/accounts/:accountId/sync", currentUser, async (req: AuthedRequest, res) => {
  noStore(res);
  const acc = db.accounts.get(String(req.params.accountId));
  if (!acc || acc.user_id !== req.uid) {
    res.status(404).json({ detail: "account not found" });
    return;
  }
  const provider = getProvider(acc.provider);
  if (!provider?.syncChannels) {
    res.status(400).json({ detail: "channel sync is unavailable for this provider" });
    return;
  }
  try {
    const creds = parseAccountCredentials(acc.credentials);
    const channels = await provider.syncChannels(creds);
    acc.credentials = serializeAccountCredentials(creds);
    acc.channels = channels;
    acc.network = [...new Set(channels.map((c) => c.identifier))].join(", ");
    db.accounts.update(acc);
    res.json({ ok: true, channels });
  } catch (err) {
    res.status(400).json({
      detail: err instanceof Error ? err.message : "could not sync channels",
    });
  }
});

app.delete("/api/accounts/:accountId", currentUser, (req: AuthedRequest, res) => {
  const acc = db.accounts.get(String(req.params.accountId));
  if (acc && acc.user_id === req.uid) {
    db.accounts.delete(acc.id);
  }
  res.json({ ok: true });
});

app.post("/api/accounts/oauth/:provider/start", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  const provider = String(req.params.provider || "");
  if (!isSocialOAuthProvider(provider)) {
    res.status(404).json({ detail: "unknown provider" });
    return;
  }
  try {
    res.json(startSocialOAuth(req.uid!, provider, resolveSocialOAuthOrigin(req)));
  } catch (err) {
    if (err instanceof SocialOAuthError) {
      res.status(err.status).json({
        detail: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
      return;
    }
    throw err;
  }
});

app.get(
  ["/api/accounts/oauth/:provider/callback", "/api/accounts/oauth/:provider/callback/"],
  async (req, res) => {
    noStore(res);
    const provider = String(req.params.provider || "");
    if (!isSocialOAuthProvider(provider)) {
      res
        .status(404)
        .type("html")
        .send(
          renderSocialOAuthCallbackHtml({
            ok: false,
            provider,
            error: "Unknown social network.",
          })
        );
      return;
    }
    try {
      const completed = await completeSocialOAuthCallback(
        provider,
        req.query as Record<string, unknown>
      );
      res.type("html").send(
        renderSocialOAuthCallbackHtml({
          ok: true,
          provider: completed.provider,
          label: completed.label,
        })
      );
    } catch (err) {
      const message =
        err instanceof SocialOAuthError
          ? err.message
          : "Could not complete authorization.";
      res
        .status(err instanceof SocialOAuthError ? err.status : 400)
        .type("html")
        .send(
          renderSocialOAuthCallbackHtml({
            ok: false,
            provider,
            error: message,
          })
        );
    }
  }
);

app.post("/api/posts", currentUser, (req: AuthedRequest, res) => {
  const { render_id, account_id, title, description, scheduled_at, channel_ids, targets } = req.body || {};
  const r = ownRender(String(render_id || ""), req.uid!);
  if (r.status !== "completed") {
    res.status(400).json({ detail: "render the clip before scheduling" });
    return;
  }
  const requested = targets === undefined ? [{ account_id, channel_ids }] : targets;
  if (!Array.isArray(requested) || !requested.length) {
    res.status(400).json({ detail: "Select at least one connected channel." });
    return;
  }
  if (
    scheduled_at !== undefined &&
    scheduled_at !== null &&
    (typeof scheduled_at !== "number" || !Number.isFinite(scheduled_at))
  ) {
    res.status(400).json({ detail: "scheduled_at must be a Unix timestamp in seconds" });
    return;
  }
  const when = typeof scheduled_at === "number" ? scheduled_at : now();
  const postTitle = String(title || "").slice(0, 500);
  const postDescription = String(description || "").slice(0, 10000);
  const posts: Post[] = [];
  const seen = new Set<string>();
  for (const selection of requested) {
    const acc = db.accounts.get(String(selection?.account_id || ""));
    if (!acc || acc.user_id !== req.uid) {
      res.status(404).json({ detail: "account not found" });
      return;
    }
    const target = resolvePostChannels(acc, selection.channel_ids);
    if (!target || seen.has(acc.id) || (targets !== undefined && Array.isArray(selection.channel_ids) && !selection.channel_ids.length)) {
      res.status(400).json({ detail: "Select at least one connected channel." });
      return;
    }
    seen.add(acc.id);
    posts.push({
      id: newId(),
      user_id: req.uid!,
      render_id: r.id,
      account_id: acc.id,
      provider: acc.provider,
      ...target,
      title: postTitle,
      description: postDescription,
      scheduled_at: when,
      status: "scheduled",
      result: null,
      error: null,
      created_at: now(),
    });
  }
  transaction(() => {
    for (const post of posts) db.posts.set(post.id, post);
  });
  res.json(targets === undefined
    ? { id: posts[0].id, scheduled_at: when }
    : { ids: posts.map((post) => post.id), scheduled_at: when });
});

app.get("/api/posts", currentUser, (req: AuthedRequest, res) => {
  const ps = db.posts.where("user_id", req.uid!)
    .sort((a, b) => b.scheduled_at - a.scheduled_at);
  res.json(ps);
});

app.patch("/api/posts/:postId", currentUser, (req: AuthedRequest, res) => {
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  try {
    const [updated] = updateScheduledPosts(req.uid!, [String(req.params.postId || "")], {
      render_id: body.render_id,
      account_id: body.account_id,
      channel_ids: body.channel_ids,
      title: body.title,
      description: body.description,
      scheduled_at: body.scheduled_at,
    });
    res.json(updated);
  } catch (err) {
    if (err instanceof PostUpdateError) {
      res.status(err.status).json({
        detail: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
      return;
    }
    throw err;
  }
});

app.delete("/api/posts/:postId", currentUser, (req: AuthedRequest, res) => {
  const p = db.posts.get(String(req.params.postId));
  if (p && p.user_id === req.uid) {
    if (p.status === "scheduled" && req.query.remove !== "true") {
      p.status = "cancelled";
      db.posts.update(p);
    } else if (p.status === "failed" || p.status === "cancelled" || req.query.remove === "true") {
      db.posts.delete(p.id);
    }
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

// ---------- settings (YouTube cookies + MCP) ----------

app.get("/api/settings/cookies", currentUser, async (req: AuthedRequest, res) => {
  noStore(res);
  res.json(await getYouTubeAccessInfo(req.uid!, auth.isAdmin(req.uid)));
});

app.put("/api/settings/cookies", currentUser, async (req: AuthedRequest, res) => {
  noStore(res);
  try {
    const raw = String(req.body?.cookies || "");
    saveUserCookies(req.uid!, raw);
    res.json(await getYouTubeAccessInfo(req.uid!, auth.isAdmin(req.uid)));
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "invalid cookies" });
  }
});

app.delete("/api/settings/cookies", currentUser, async (req: AuthedRequest, res) => {
  noStore(res);
  deleteUserCookies(req.uid!);
  res.json({ ok: true, ...(await getYouTubeAccessInfo(req.uid!, auth.isAdmin(req.uid))) });
});

for (const scope of ["settings", "admin"]) {
  const base = `/api/${scope}/cookies/entries`;
  const guards = scope === "admin" ? [currentUser, requireAdmin] : [currentUser];
  const owner = (req: AuthedRequest) => scope === "admin" ? "server" as const : req.uid!;

  app.get(base, ...guards, (req: AuthedRequest, res) => {
    noStore(res);
    res.json({ entries: listCookieEntries(owner(req)) });
  });

  app.post(base, ...guards, (req: AuthedRequest, res) => {
    noStore(res);
    try {
      addCookieEntry(owner(req), String(req.body?.name || ""), String(req.body?.cookies || ""));
      res.status(201).json({ entries: listCookieEntries(owner(req)) });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : "Invalid cookies" });
    }
  });

  app.delete(base + "/:id", ...guards, (req: AuthedRequest, res) => {
    noStore(res);
    removeCookieEntry(owner(req), String(req.params.id));
    res.json({ entries: listCookieEntries(owner(req)) });
  });
}

app.route("/api/settings/cookies/:platform")
  .all(currentUser)
  .put((req: AuthedRequest, res) => {
    noStore(res);
    try {
      updatePlatformCookies(req.uid!, String(req.params.platform), String(req.body?.cookies || ""));
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : "Invalid cookies" });
    }
  })
  .delete((req: AuthedRequest, res) => {
    noStore(res);
    try {
      updatePlatformCookies(req.uid!, String(req.params.platform), null);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : "Invalid cookies" });
    }
  });

app.get("/api/settings/ai", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  res.json(getUserAiPublicInfo(req.uid!, auth.isAdmin(req.uid)));
});

app.put("/api/settings/ai", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  try {
    const info = saveUserAiConfig(req.uid!, req.body || {});
    res.json(info);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "invalid AI configuration" });
  }
});

app.post("/api/settings/ai/test", currentUser, async (req: AuthedRequest, res) => {
  noStore(res);
  try {
    const result = await testUserAiConfig(req.uid!, req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "failed to test AI API" });
  }
});

app.delete("/api/settings/ai", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  deleteUserAiConfig(req.uid!);
  res.json(getUserAiPublicInfo(req.uid!, auth.isAdmin(req.uid)));
});

app.get("/api/settings/mcp", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  const ai = getUserAiPublicInfo(req.uid!, auth.isAdmin(req.uid));
  res.json({
    gemini_configured: ai.configured,
    ai,
    tokens: listMcpTokens(req.uid!),
    sessions: listMcpSessions(req.uid!),
  });
});

app.post("/api/settings/mcp/tokens", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  const label: unknown = req.body?.label ?? "";
  if (typeof label !== "string" || label.length > 60 || /[<>\x00-\x1f\x7f]/.test(label)) {
    res.status(400).json({ detail: "Enter a token label of up to 60 characters without markup." });
    return;
  }
  res.json(createMcpToken(req.uid!, label));
});

app.delete("/api/settings/mcp/tokens/:tokenId", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  revokeMcpToken(req.uid!, String(req.params.tokenId));
  res.json({ ok: true });
});

app.delete("/api/settings/mcp/sessions/:sessionId", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  disconnectMcpSession(req.uid!, String(req.params.sessionId));
  res.json({ ok: true });
});

// ---------- admin (site owner only) ----------

app.get("/api/admin/overview", currentUser, requireAdmin, async (req: AuthedRequest, res) => {
  noStore(res);
  const requestedPage = typeof req.query.users_page === "string" && /^\d+$/.test(req.query.users_page)
    ? Number(req.query.users_page)
    : 1;
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  res.json({
    ...getAdminUsersPage(page),
    registration: {
      open: auth.registrationOpen(),
      env_locked: auth.isRegistrationEnvLocked(),
    },
    system: services.getSystemStatus(),
    whisper: {
      available: await hasWhisper(),
      model: whisperInfo().model,
    },
    pot: await checkPotProvider(),
    server_cookies: getServerCookiesInfo(),
    smart_framing_engine: db.siteSettings.smart_framing_engine ?? "pyautoflip",
    oauth_registration: getOAuthRegistrationPolicy(),
    social_apps: getAdminSocialAppsInfo(resolveSocialOAuthOrigin(req)),
    concurrency: services.getConcurrencySettings(),
    default_ai: getAdminDefaultAiPublicInfo(),
    env_defaults: {
      cookies_configured: Boolean(COOKIES_FILE && fs.existsSync(COOKIES_FILE)),
    },
  });
});

app.get("/api/admin/queue", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  const query = (name: string) => typeof req.query[name] === "string" ? req.query[name] as string : "";
  const page = Number(query("page"));
  res.json(services.getAdminQueue(
    query("search").trim().slice(0, 254).toLowerCase(), query("stage"), query("status"),
    Number.isSafeInteger(page) && page > 0 ? page : 1
  ));
});

app.put("/api/admin/social-apps/:provider", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  const provider = String(req.params.provider || "");
  if (!isSocialOAuthProvider(provider)) {
    res.status(404).json({ detail: "unknown provider" });
    return;
  }
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    res.json(saveAdminSocialAppConfig(provider, body, resolveSocialOAuthOrigin(req)));
  } catch (err) {
    if (err instanceof SocialOAuthError) {
      res.status(err.status).json({
        detail: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
      return;
    }
    throw err;
  }
});

app.delete("/api/admin/social-apps/:provider", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  const provider = String(req.params.provider || "");
  if (!isSocialOAuthProvider(provider)) {
    res.status(404).json({ detail: "unknown provider" });
    return;
  }
  res.json(deleteAdminSocialAppConfig(provider, resolveSocialOAuthOrigin(req)));
});

app.put("/api/admin/oauth", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  const policy = saveOAuthRegistrationPolicy(req.body?.mode, req.body?.redirect_uris);
  if (!policy) {
    res.status(400).json({ code: "invalid_oauth_registration_policy", detail: "Invalid OAuth registration policy or callback URLs." });
    return;
  }
  res.json(policy);
});

app.put("/api/admin/smart-framing", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  const engine = req.body?.engine;
  if (engine !== "builtin" && engine !== "pyautoflip") {
    res.status(400).json({ code: "invalid_smart_framing_engine", detail: "Invalid smart framing engine." });
    return;
  }
  transaction(() => db.settings.set(1, { ...db.siteSettings, smart_framing_engine: engine }));
  res.json({ engine });
});

app.put("/api/admin/concurrency", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  try {
    res.json(services.updateConcurrencySettings(req.body || {}));
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "invalid concurrency settings" });
  }
});

app.put("/api/admin/ai", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  try {
    res.json(saveServerDefaultAiConfig(req.body || {}));
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "invalid AI configuration" });
  }
});

app.delete("/api/admin/ai", currentUser, requireAdmin, (_req: AuthedRequest, res) => {
  noStore(res);
  res.json({ ok: true, ...deleteServerDefaultAiConfig() });
});

app.post("/api/admin/ai/test", currentUser, requireAdmin, async (req: AuthedRequest, res) => {
  noStore(res);
  try {
    const out = await testServerDefaultAiConfig(req.body || {});
    res.json(out);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "failed to test AI API" });
  }
});

app.put("/api/admin/cookies", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  try {
    const raw = String(req.body?.cookies || "");
    res.json(saveServerCookies(raw));
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "invalid cookies" });
  }
});

app.delete("/api/admin/cookies", currentUser, requireAdmin, (_req: AuthedRequest, res) => {
  noStore(res);
  deleteServerCookies();
  res.json({ ok: true, ...getServerCookiesInfo() });
});

app.post("/api/admin/pot/test", currentUser, requireAdmin, async (_req: AuthedRequest, res) => {
  noStore(res);
  const status = await checkPotProvider(true);
  if (!status.configured) {
    res.status(400).json({ detail: "POT provider URL is not configured" });
    return;
  }
  if (!status.available) {
    res.status(400).json({ detail: status.error || "POT provider unreachable" });
    return;
  }
  res.json({ ok: true, ...status });
});

app.post("/api/admin/registration", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  if (typeof req.body?.enabled !== "boolean") {
    res.status(400).json({ detail: "enabled must be a boolean" });
    return;
  }
  try {
    const open = auth.setRegistrationOpen(req.body.enabled);
    res.json({
      open,
      env_locked: auth.isRegistrationEnvLocked(),
    });
  } catch (err) {
    const e = err as Error & { status?: number };
    res.status(e.status || 400).json({ detail: e.message });
  }
});

app.get("/api/admin/users", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  const page = Number(typeof req.query.page === "string" ? req.query.page : 1);
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 254) : "";
  const role = typeof req.query.role === "string" && ["user", "paid", "admin"].includes(req.query.role)
    ? req.query.role
    : "";
  res.json(getAdminUsersPage(Number.isSafeInteger(page) && page > 0 ? page : 1, search, role));
});

app.patch("/api/admin/users/:userId/role", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  const targetUid = Number(req.params.userId);
  const role = req.body?.role;
  if (!Number.isInteger(targetUid) || targetUid <= 0) {
    res.status(400).json({ detail: "invalid user id" });
    return;
  }
  if (role !== "admin" && role !== "paid" && role !== "user") {
    res.status(400).json({ detail: "Invalid account role.", code: "invalid_account_role" });
    return;
  }
  const u = db.users.get(targetUid);
  if (!u) {
    res.status(404).json({ detail: "user not found" });
    return;
  }
  if (targetUid === req.uid && role !== "admin") {
    res.status(400).json({ detail: "cannot remove your own admin role" });
    return;
  }
  if (auth.getUserRole(targetUid) === "admin" && role !== "admin") {
    const adminCount = [...db.users.values()].filter((x) => auth.getUserRole(x.id) === "admin").length;
    if (adminCount <= 1) {
      res.status(400).json({ detail: "at least one admin is required" });
      return;
    }
  }
  u.role = role;
  db.users.update(u);
  res.json({ id: u.id, email: u.email, role: u.role });
});

app.delete("/api/admin/users/:userId", currentUser, requireAdmin, (req: AuthedRequest, res) => {
  noStore(res);
  const targetUid = Number(req.params.userId);
  if (!Number.isInteger(targetUid) || targetUid <= 0) {
    res.status(400).json({ detail: "invalid user id" });
    return;
  }
  if (targetUid === req.uid) {
    res.status(400).json({ detail: "cannot delete your own account" });
    return;
  }
  try {
    deleteUserAccount(targetUid);
    res.json({ ok: true });
  } catch (error) {
    if (!(error instanceof auth.AuthError)) throw error;
    res.status(error.status).json({ detail: error.message, code: error.code });
  }
});

function deleteUserAccount(userId: number): void {
  transaction(() => {
    const user = db.users.get(userId);
    if (!user) throw new auth.AuthError(404, "user not found");
    if (user.role === "admin" && db.users.where("role", "admin").length <= 1) {
      throw new auth.AuthError(400, "Cannot delete the only administrator.", "profile_last_admin");
    }

    for (const video of db.videos.where("user_id", userId)) services.deleteVideoProject(video.id);
    for (const account of db.accounts.where("user_id", userId)) db.accounts.delete(account.id);
    for (const post of db.posts.where("user_id", userId)) db.posts.delete(post.id);
    for (const job of db.jobs.where("user_id", userId)) db.jobs.delete(job.id);
    for (const token of db.mcpTokens.where("user_id", userId)) db.mcpTokens.delete(token.id);
    for (const session of db.mcpSessions.where("user_id", userId)) db.mcpSessions.delete(session.id);
    for (const token of db.oauthRefreshTokens.where("user_id", userId)) db.oauthRefreshTokens.delete(token.id);
    for (const session of db.sessions.where("user_id", userId)) db.sessions.delete(session.token_hash);
    deleteUserAiConfig(userId);
    deleteUserCookies(userId);
    db.users.delete(userId);
  });
}

// ---------- OAuth 2.1 consent (MCP clients) ----------

app.get("/api/oauth/inspect", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  try {
    const info = validateAuthorizeRequest(req.query as Record<string, unknown>);
    res.json({ ok: true, ...info });
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "invalid OAuth parameters" });
  }
});

app.post("/api/oauth/approve", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    res.json(approveOAuthAuthorization(req.uid!, body, auth.getRequestOrigin(req)));
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "OAuth authorization failed" });
  }
});

app.post("/api/oauth/deny", currentUser, (req: AuthedRequest, res) => {
  noStore(res);
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    res.json(denyOAuthAuthorization(body));
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : "invalid redirect_uri" });
  }
});

mountOAuthRoutes(app);
mountMcpRoutes(app);

app.get("/v/:videoId", (req, res) => {
  res.redirect("/#/v/" + encodeURIComponent(req.params.videoId));
});

// Static frontend
app.get("/favicon.ico", (_req, res) => {
  res.redirect("/favicon.svg");
});
app.use(express.static(path.join(process.cwd(), "public")));

// 404 catch-all (styled Cutso HTML page for browsers, JSON for API/clients)
app.use((req: Request, res: Response) => {
  if (req.path.startsWith("/api/") || req.path === "/api") {
    res.status(404).json({ detail: "not found" });
    return;
  }
  if (wantsHtmlError(req)) {
    res.status(404).type("html").send(
      renderErrorPage({
        status: 404,
        kind: "not_found",
        title: "Page not found",
        message: "The page you are looking for does not exist or has been moved.",
        path: req.path,
      })
    );
    return;
  }
  res.status(404).json({ error: "not_found", detail: "Route not found" });
});

// Error handler for helper throws (e.g. ownVideo/ownClip 404), Multer limits, and unexpected errors
app.use((err: Error & { status?: number; type?: string; code?: string }, req: Request, res: Response, next: NextFunction) => {
  if (req.file?.path) {
    fs.rmSync(req.file.path, { force: true });
  }
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err instanceof multer.MulterError) {
    const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    const detail = err.code === "LIMIT_FILE_SIZE"
      ? "Uploaded file exceeds the server size limit."
      : err.message || "Invalid upload request.";
    res.status(status).json({ detail, code: err.code.toLowerCase() });
    return;
  }
  const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
  const detail = err.type === "entity.parse.failed" ? "Invalid request body." :
    status >= 500 ? "Unexpected server error." : err.message || "Invalid request.";
  if (!req.path.startsWith("/api/") && !req.path.startsWith("/mcp") && wantsHtmlError(req)) {
    res.status(status).type("html").send(
      renderErrorPage({
        status,
        kind: status === 404 ? "not_found" : "server_error",
        title: status === 404 ? "Page not found" : "Something went wrong",
        message: detail,
        path: req.path,
      })
    );
    return;
  }
  res.status(status).json({ detail });
});

await services.resumeInterruptedJobsOnBoot();
services.startScheduler();
const server = app.listen(PORT, "0.0.0.0", () => {
  const address = server.address();
  console.log(`Cutso listening on http://0.0.0.0:${typeof address === "object" && address ? address.port : PORT}`);
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    void services
      .shutdownGracefully(
        sig,
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            setTimeout(resolve, 1500);
          })
      )
      .finally(() => {
        process.exit(0);
      });
  });
}
