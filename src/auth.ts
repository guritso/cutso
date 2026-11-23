import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, PUBLIC_URL, SECRET_KEY, ensureDirs } from "./config.js";
import { allocUserId, db, now } from "./store.js";

export const COOKIE = "cutso_session";
export const MAX_AGE = 60 * 60 * 24 * 30;

let cachedSecret = "";

export function getSecret(): string {
  if (SECRET_KEY) return SECRET_KEY;
  if (cachedSecret) return cachedSecret;
  ensureDirs();
  const secretFile = path.join(DATA_DIR, ".secret");
  try {
    if (fs.existsSync(secretFile)) {
      cachedSecret = fs.readFileSync(secretFile, "utf-8").trim();
      if (cachedSecret) return cachedSecret;
    }
    cachedSecret = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(secretFile, cachedSecret, { mode: 0o600 });
  } catch {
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
  const first = db.users.size === 0;
  return first || process.env.CUTSO_ALLOW_REGISTRATION === "1";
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
    throw new AuthError(400, "e-mail inválido ou senha com menos de 8 caracteres");
  }
  if (!registrationOpen()) {
    throw new AuthError(403, "cadastro fechado neste servidor");
  }
  for (const u of db.users.values()) {
    if (u.email === cleanEmail) {
      throw new AuthError(400, "e-mail já cadastrado");
    }
  }
  const id = allocUserId();
  db.users.set(id, {
    id,
    email: cleanEmail,
    password_hash: hashPassword(password),
    created_at: now(),
  });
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

export function makeToken(userId: number): string {
  return signPayload({ u: userId, iat: now() }, "cutso-session");
}

export function readToken(token: string | undefined): number | null {
  if (!token) return null;
  const parsed = verifySignedPayload<{ u: number }>(
    token,
    "cutso-session",
    MAX_AGE
  );
  if (!parsed || typeof parsed.u !== "number") return null;
  return db.users.has(parsed.u) ? parsed.u : null;
}

export function makePublicToken(renderId: string): string {
  return signPayload({ r: renderId }, "cutso-public");
}

export function readPublicToken(token: string): string | null {
  const parsed = verifySignedPayload<{ r: string }>(token, "cutso-public");
  return parsed?.r ?? null;
}

export function publicRenderUrl(renderId: string): string | null {
  if (!PUBLIC_URL.startsWith("https://")) return null;
  const tok = makePublicToken(renderId);
  return `${PUBLIC_URL}/public/render/${tok}.mp4`;
}
