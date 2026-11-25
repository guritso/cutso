import crypto from "node:crypto";
import { HAS_EXPLICIT_PUBLIC_URL, PUBLIC_URL, SECRET_KEY } from "./config.js";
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

function isLocalOrPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
  if (!h.includes(".")) return true;
  if (/\.(local|internal|lan|localhost|test)$/i.test(h)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) return true;
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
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
    const m = forwarded.match(/\bproto=(https|http)\b/i);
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

  // Public FQDN behind a reverse proxy (Cloudflare/Traefik/Nginx) without explicit non-443 port:
  // inner HTTP hops often overwrite X-Forwarded-Proto to "http", so infer HTTPS for standard public URLs.
  const portMatch = rawHost.match(/:(\d{1,5})$/);
  const explicitPort = portMatch ? portMatch[1] : "";
  const hasProxyHint = Boolean(
    headers["cf-ray"] ||
      headers["cf-connecting-ip"] ||
      headers["x-forwarded-for"] ||
      headers["x-forwarded-host"] ||
      headers["x-real-ip"] ||
      headers.forwarded ||
      headers.via
  );
  if (
    rawHost &&
    !isLocalOrPrivateHost(hostOnly) &&
    (!explicitPort || explicitPort === "443") &&
    hasProxyHint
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
        return PUBLIC_URL;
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

