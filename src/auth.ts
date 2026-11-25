import crypto from "node:crypto";
import { PUBLIC_URL, SECRET_KEY } from "./config.js";
import { allocUserId, db, now, saveStore } from "./store.js";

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

export function registrationOpen(): boolean {
  return process.env.CUTSO_ALLOW_REGISTRATION !== "0";
}

export class AuthError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function register(email: string, password: string): number {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail.includes("@") || password.length < 8) {
    throw new AuthError(400, "Invalid email or password under 8 characters");
  }
  if (!registrationOpen()) {
    throw new AuthError(403, "Registration is disabled on this server");
  }
  for (const u of db.users.values()) {
    if (u.email === cleanEmail) {
      throw new AuthError(400, "Email is already registered");
    }
  }
  const id = allocUserId();
  db.users.set(id, {
    id,
    email: cleanEmail,
    password_hash: hashPassword(password),
    created_at: now(),
  });
  saveStore();
  return id;
}

export function login(email: string, password: string): number | null {
  const cleanEmail = email.trim().toLowerCase();
  for (const u of db.users.values()) {
    if (u.email === cleanEmail && verifyPassword(password, u.password_hash)) {
      return u.id;
    }
  }
  return null;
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
  // Prune expired sessions occasionally while keeping active ones
  for (const [k, s] of db.sessions.entries()) {
    if (s.expires_at <= ts) db.sessions.delete(k);
  }
  db.sessions.set(token_hash, {
    token_hash,
    user_id: userId,
    expires_at: ts + MAX_AGE,
    created_at: ts,
  });
  saveStore();
  return token;
}

export function readToken(token: string | undefined): number | null {
  if (!token) return null;
  if (token.startsWith("cs_")) {
    const rec = db.sessions.get(hashSessionToken(token));
    if (!rec) return null;
    if (rec.expires_at <= now()) {
      db.sessions.delete(rec.token_hash);
      saveStore();
      return null;
    }
    return db.users.has(rec.user_id) ? rec.user_id : null;
  }
  const parsed = verifySignedPayload<{ u: number }>(
    token,
    "cutso-session",
    MAX_AGE
  );
  if (!parsed || typeof parsed.u !== "number") return null;
  return db.users.has(parsed.u) ? parsed.u : null;
}

export function revokeToken(token: string | undefined): void {
  if (!token || !token.startsWith("cs_")) return;
  const key = hashSessionToken(token);
  if (db.sessions.delete(key)) {
    saveStore();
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

export function getRequestOrigin(req: {
  headers: Record<string, string | string[] | undefined>;
  protocol?: string;
}): string {
  const rawProto = String(req.headers["x-forwarded-proto"] || req.protocol || "http")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const proto = rawProto === "https" ? "https" : "http";
  const rawHost = String(req.headers["x-forwarded-host"] || req.headers.host || "")
    .split(",")[0]
    .trim();
  if (rawHost && /^[a-z0-9.-]+(:\d{1,5})?$/i.test(rawHost)) {
    return `${proto}://${rawHost}`;
  }
  return PUBLIC_URL;
}

