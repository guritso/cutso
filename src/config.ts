import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DATA_DIR = path.resolve(
  process.env.CUTSO_DATA || path.join(os.tmpdir(), "cutso-data")
);
export const VIDEOS_DIR = path.join(DATA_DIR, "videos");
export const RENDERS_DIR = path.join(DATA_DIR, "renders");
export const UPLOADS_DIR = path.join(DATA_DIR, "uploads");

// Local transcription with faster-whisper (CPU). No external API is used.
export const WHISPER_MODEL = process.env.CUTSO_WHISPER_MODEL || "small";
export const WHISPER_THREADS = Number(
  process.env.CUTSO_WHISPER_THREADS || os.cpus().length || 2
);
// "auto" detects the audio language; alternatively, specify a code such as "pt", "en", or "es".
export const WHISPER_LANGUAGE = process.env.CUTSO_WHISPER_LANGUAGE || "auto";
export const WHISPER_BEAM = Math.max(1, Number(process.env.CUTSO_WHISPER_BEAM || 5));
// Model directory (the Docker image already contains the downloaded model).
export const WHISPER_DIR =
  process.env.CUTSO_WHISPER_DIR || path.join(DATA_DIR, "models");
// Maximum time (s) per transcription; 0 = automatic (proportional to duration).
export const WHISPER_TIMEOUT = Number(process.env.CUTSO_WHISPER_TIMEOUT || 0);
export const PYTHON_BIN = process.env.CUTSO_PYTHON || "python3";
export const COOKIES_FILE = process.env.CUTSO_COOKIES || "";

function normalizePotProviderUrl(raw: string | undefined): string {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/[\s;"'`]/.test(trimmed)) return "";
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.origin;
  } catch {
    return "";
  }
}

export const POT_PROVIDER_URL = normalizePotProviderUrl(process.env.CUTSO_POT_PROVIDER_URL);

export const SECRET_KEY = process.env.CUTSO_SECRET_KEY || "";
export function isLocalOrPrivateHost(hostname: string): boolean {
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

function normalizePublicUrl(raw: string | undefined, port: number): { explicit: boolean; url: string } {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) {
    return { explicit: false, url: `http://localhost:${port}` };
  }
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  let candidate = trimmed;
  if (!hasScheme) {
    const hostPort = trimmed.split("/")[0];
    const portMatch = hostPort.match(/:(\d{1,5})$/);
    const explicitPort = portMatch ? portMatch[1] : "";
    const hostOnly = hostPort.replace(/:\d+$/, "");
    const useHttp = isLocalOrPrivateHost(hostOnly) || (Boolean(explicitPort) && explicitPort !== "443");
    candidate = `${useHttp ? "http" : "https"}://${trimmed}`;
  }
  try {
    const u = new URL(candidate);
    if (
      u.protocol === "http:" &&
      !isLocalOrPrivateHost(u.hostname) &&
      (!u.port || u.port === "443")
    ) {
      u.protocol = "https:";
      if (u.port === "443") u.port = "";
    }
    return { explicit: true, url: u.origin };
  } catch {
    return { explicit: true, url: candidate.replace(/\/+$/, "") };
  }
}

export function parseByteSize(raw: string | undefined, fallbackBytes: number): number {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return fallbackBytes;
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib)?$/i);
  if (!match) return fallbackBytes;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return fallbackBytes;
  const unit = (match[2] || "b").toLowerCase();
  const multiplier =
    unit.startsWith("g") ? 1024 * 1024 * 1024 :
    unit.startsWith("m") ? 1024 * 1024 :
    unit.startsWith("k") ? 1024 : 1;
  const bytes = Math.floor(value * multiplier);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : fallbackBytes;
}

export const MAX_UPLOAD_BYTES = parseByteSize(
  process.env.CUTSO_MAX_UPLOAD_SIZE,
  2 * 1024 * 1024 * 1024
);

export function parseTrustProxy(raw: string | undefined): boolean | number | string | string[] {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "loopback, linklocal, uniquelocal";
  const lower = trimmed.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false" || lower === "0") return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  if (trimmed.includes(",")) {
    return trimmed.split(",").map((part) => part.trim()).filter(Boolean);
  }
  return trimmed;
}

export const TRUST_PROXY = parseTrustProxy(process.env.CUTSO_TRUST_PROXY);

export const PORT = Number(process.env.PORT || 3000);
const normalizedPublic = normalizePublicUrl(process.env.CUTSO_PUBLIC_URL, PORT);
export const HAS_EXPLICIT_PUBLIC_URL = normalizedPublic.explicit;
export const PUBLIC_URL = normalizedPublic.url;

export function ensureDirs(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(DATA_DIR, 0o700);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX permissions.
  }
  for (const dir of [VIDEOS_DIR, RENDERS_DIR, UPLOADS_DIR]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}
