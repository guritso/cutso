import crypto from "node:crypto";
import { HAS_EXPLICIT_PUBLIC_URL, PUBLIC_URL, SECRET_KEY, isLocalOrPrivateHost } from "./config.js";
import { insertUser, db, now, pruneExpiredSessions, transaction, type UserRole } from "./store.js";

export const COOKIE = "cutso_session";
export const MAX_AGE = 60 * 60 * 24 * 30;

let cachedSecret = "";

export function getSecret(): string {
  if (SECRET_KEY) return SECRET_KEY;
  if (!cachedSecret) {
    cachedSecret = crypto.randomBytes(32).toString("hex");
  }
  return cachedSecret;
}

export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return `${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  try {
    const [saltHex, hashHex] = stored.split("$");
    if (!saltHex || !hashHex) return false;
    const derived = crypto.scryptSync(
      pw,
      Buffer.from(saltHex, "hex"),
      32,
      { N: 16384, r: 8, p: 1 }
    );
    const expected = Buffer.from(hashHex, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function isRegistrationEnvLocked(): boolean {
  return process.env.CUTSO_ALLOW_REGISTRATION === "0";
}

export function registrationOpen(): boolean {
  if (isRegistrationEnvLocked()) return false;
  if (db.users.size === 0) return true;
  return db.siteSettings.allow_registration !== false;
}

export function setRegistrationOpen(enabled: boolean): boolean {
  if (isRegistrationEnvLocked()) {
    throw new AuthError(400, "Registration is locked by CUTSO_ALLOW_REGISTRATION=0");
  }
  db.settings.set(1, { ...db.siteSettings, allow_registration: Boolean(enabled) });
  return registrationOpen();
}

export function getUserRole(userId: number | undefined): UserRole {
  if (typeof userId !== "number") return "user";
  return db.users.get(userId)?.role ?? "user";
}

export function isAdmin(userId: number | undefined): boolean {
  return getUserRole(userId) === "admin";
}

export class AuthError extends Error {
  status: number;
  constructor(status: number, message: string, readonly code?: string) {
    super(message);
    this.status = status;
  }
}

export function register(email: string, password: string): number {
  if (typeof email !== "string" || typeof password !== "string") {
    throw new AuthError(400, "Invalid email or password");
  }
  const cleanEmail = email.trim().toLowerCase();
  if (cleanEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new AuthError(400, "Enter a valid email address.");
  }
  if (password.length < 8 || password.length > 256) {
    throw new AuthError(400, "Use 8 to 256 characters for your password.");
  }
  const passwordHash = hashPassword(password);
  return transaction(() => {
    if (!registrationOpen()) {
      throw new AuthError(403, "Registration is disabled on this server");
    }
    const wasEmpty = db.users.size === 0;
    if (db.users.where("email", cleanEmail).length) {
      throw new AuthError(400, "Email is already registered");
    }
    const userId = insertUser(cleanEmail, passwordHash);
    if (wasEmpty && process.env.CUTSO_ALLOW_REGISTRATION !== "1") {
      db.settings.set(1, { ...db.siteSettings, allow_registration: false });
    }
    return userId;
  });
}

export function login(email: string, password: string): number | null {
  if (
    typeof email !== "string" ||
    typeof password !== "string" ||
    email.length > 320 ||
    password.length === 0 ||
    password.length > 256
  ) {
    return null;
  }
  const cleanEmail = email.trim().toLowerCase();
  const user = db.users.where("email", cleanEmail)[0];
  return user && verifyPassword(password, user.password_hash) ? user.id : null;
}

export function updateProfile(userId: number, input: {
  display_name?: unknown;
  email?: unknown;
  current_password?: unknown;
  new_password?: unknown;
}) {
  return transaction(() => {
    const user = db.users.get(userId);
    if (!user) throw new AuthError(404, "account not found");

    if (input.display_name !== undefined) {
      if (typeof input.display_name !== "string" || input.display_name.trim().length > 80) {
        throw new AuthError(400, "Display name must be at most 80 characters.", "profile_invalid_name");
      }
      user.display_name = input.display_name.trim() || undefined;
    }

    let email = user.email;
    if (input.email !== undefined) {
      if (typeof input.email !== "string") {
        throw new AuthError(400, "Enter a valid email address.", "profile_invalid_email");
      }
      email = input.email.trim().toLowerCase();
      if (email !== user.email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        throw new AuthError(400, "Enter a valid email address.", "profile_invalid_email");
      }
    }

    const changingCredentials = email !== user.email || input.new_password !== undefined;
    let token: string | undefined;
    if (changingCredentials) {
      if (
        typeof input.current_password !== "string" ||
        input.current_password.length === 0 ||
        input.current_password.length > 256 ||
        !verifyPassword(input.current_password, user.password_hash)
      ) {
        throw new AuthError(403, "The current password is incorrect.", "profile_incorrect_password");
      }
      if (email !== user.email && db.users.where("email", email).length) {
        throw new AuthError(409, "This email address is already in use.", "profile_email_taken");
      }
      if (input.new_password !== undefined) {
        if (typeof input.new_password !== "string" || input.new_password.length < 8 || input.new_password.length > 256) {
          throw new AuthError(400, "Use 8 to 256 characters for your new password.", "profile_password_length");
        }
        user.password_hash = hashPassword(input.new_password);
      }
      user.email = email;
      user.credentials_updated_at = Math.floor(now());
      for (const session of db.sessions.where("user_id", userId)) {
        db.sessions.delete(session.token_hash);
      }
      token = makeToken(userId);
    }

    db.users.update(user);
    return { user, token };
  });
}

function signPayload(payload: object, salt: string): string {
  const data = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", `${salt}:${getSecret()}`)
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}

function verifySignedPayload<T>(
  token: string,
  salt: string,
  maxAgeSec?: number
): T | null {
  try {
    const dot = token.lastIndexOf(".");
    if (dot <= 0) return null;
    const data = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = crypto
      .createHmac("sha256", `${salt}:${getSecret()}`)
      .update(data)
      .digest("base64url");
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }
    const parsed = JSON.parse(
      Buffer.from(data, "base64url").toString("utf-8")
    ) as T & { iat?: number };
    if (maxAgeSec && typeof parsed.iat === "number") {
      if (now() - parsed.iat > maxAgeSec) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function makeToken(userId: number): string {
  const token = `cs_${crypto.randomBytes(32).toString("base64url")}`;
  const token_hash = hashSessionToken(token);
  const ts = now();
  pruneExpiredSessions(ts);
  db.sessions.set(token_hash, {
    token_hash,
    user_id: userId,
    expires_at: ts + MAX_AGE,
    created_at: ts,
  });
  return token;
}

export function readToken(token: string | undefined): number | null {
  if (!token) return null;
  const ts = now();
  if (token.startsWith("cs_")) {
    const rec = db.sessions.get(hashSessionToken(token));
    if (!rec) return null;
    if (rec.expires_at <= ts) {
      db.sessions.delete(rec.token_hash);
      return null;
    }
    return db.users.has(rec.user_id) ? rec.user_id : null;
  }
  const tokenHash = hashSessionToken(token);
  const revokedExp = db.revokedTokens.get(tokenHash);
  if (revokedExp && revokedExp > ts) {
    return null;
  }
  const parsed = verifySignedPayload<{ u: number }>(
    token,
    "cutso-session",
    MAX_AGE
  );
  if (!parsed || typeof parsed.u !== "number") return null;
  const user = db.users.get(parsed.u);
  return user && user.credentials_updated_at == null ? user.id : null;
}

export function revokeToken(token: string | undefined): void {
  if (!token) return;
  const ts = now();
  pruneExpiredSessions(ts);
  if (token.startsWith("cs_")) {
    const key = hashSessionToken(token);
    db.sessions.delete(key);
    return;
  }
  const parsed = verifySignedPayload<{ u: number }>(
    token,
    "cutso-session",
    MAX_AGE
  );
  if (parsed && typeof parsed.u === "number") {
    db.revokedTokens.set(hashSessionToken(token), ts + MAX_AGE);
  }
}

export function makePublicToken(renderId: string): string {
  return signPayload({ r: renderId }, "cutso-public");
}

export function readPublicToken(token: string): string | null {
  const parsed = verifySignedPayload<{ r: string }>(token, "cutso-public");
  return parsed?.r ?? null;
}

export function publicRenderUrl(renderId: string, baseOrigin?: string): string | null {
  const origin = PUBLIC_URL.startsWith("https://")
    ? PUBLIC_URL
    : baseOrigin && baseOrigin.startsWith("https://")
      ? baseOrigin.replace(/\/+$/, "")
      : "";
  if (!origin) return null;
  const tok = makePublicToken(renderId);
  return `${origin}/public/render/${tok}.mp4`;
}

function headerFirst(val: string | string[] | undefined): string {
  return String(Array.isArray(val) ? val[0] : val || "")
    .split(",")[0]
    .trim();
}

function detectHttpsScheme(
  headers: Record<string, string | string[] | undefined>,
  reqProtocol: string | undefined,
  rawHost: string
): "https" | "http" {
  const cfVisitor = headerFirst(headers["cf-visitor"]);
  if (cfVisitor) {
    try {
      const parsed = JSON.parse(cfVisitor) as { scheme?: string };
      if (String(parsed.scheme || "").toLowerCase() === "https") return "https";
    } catch {
      if (/https/i.test(cfVisitor)) return "https";
    }
  }

  const forwarded = String(headers.forwarded || "");
  if (forwarded) {
    const m = forwarded.match(/\bproto="?(https|http)"?\b/i);
    if (m && m[1].toLowerCase() === "https") return "https";
  }

  const xfpList = String(headers["x-forwarded-proto"] || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (xfpList.includes("https")) return "https";

  if (
    headerFirst(headers["x-forwarded-ssl"]).toLowerCase() === "on" ||
    headerFirst(headers["front-end-https"]).toLowerCase() === "on" ||
    headerFirst(headers["x-url-scheme"]).toLowerCase() === "https" ||
    headerFirst(headers["x-scheme"]).toLowerCase() === "https"
  ) {
    return "https";
  }

  if (headerFirst(headers["x-forwarded-port"]) === "443") return "https";
  if (String(reqProtocol || "").toLowerCase() === "https") return "https";

  const hostOnly = rawHost.replace(/:\d+$/, "").toLowerCase();
  for (const hName of ["origin", "referer"] as const) {
    const val = headerFirst(headers[hName]);
    if (!val) continue;
    try {
      const u = new URL(val);
      if (u.protocol === "https:" && u.hostname.toLowerCase() === hostOnly) {
        return "https";
      }
    } catch {
      // ignore invalid origin/referer
    }
  }

  // Public FQDN on standard port (no explicit port or :443):
  // Reverse proxies / tunnels (Cloudflare, Traefik, Nginx) may omit proxy headers
  // or overwrite X-Forwarded-Proto to "http" on inner hops; OAuth/MCP requires https://.
  const portMatch = rawHost.match(/:(\d{1,5})$/);
  const explicitPort = portMatch ? portMatch[1] : "";
  if (
    rawHost &&
    !isLocalOrPrivateHost(hostOnly) &&
    (!explicitPort || explicitPort === "443")
  ) {
    return "https";
  }

  return "http";
}

export function getRequestOrigin(req: {
  headers: Record<string, string | string[] | undefined>;
  protocol?: string;
}): string {
  const rawHost = String(req.headers["x-forwarded-host"] || req.headers.host || "")
    .split(",")[0]
    .trim();

  if (HAS_EXPLICIT_PUBLIC_URL) {
    try {
      const pub = new URL(PUBLIC_URL);
      if (!rawHost || rawHost.replace(/:\d+$/, "").toLowerCase() === pub.hostname.toLowerCase()) {
        return pub.origin;
      }
    } catch {
      return PUBLIC_URL;
    }
  }

  if (rawHost && (/^[a-z0-9.-]+(:\d{1,5})?$/i.test(rawHost) || /^\[[0-9a-f:]+\](:\d{1,5})?$/i.test(rawHost))) {
    const proto = detectHttpsScheme(req.headers, req.protocol, rawHost);
    const normalizedHost =
      proto === "https"
        ? rawHost.replace(/:443$/, "")
        : rawHost.replace(/:80$/, "");
    return `${proto}://${normalizedHost}`;
  }
  return PUBLIC_URL;
}

