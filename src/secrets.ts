import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.js";
import { transaction } from "./database.js";
import { db } from "./store.js";

const CIPHER_PREFIX = "enc:v1:";
const HKDF_SALT = Buffer.from("cutso-at-rest-salt-v1", "utf8");
const HKDF_INFO = Buffer.from("cutso-credentials-v1", "utf8");

export type SecretPurpose = "account-credentials" | "ai-api-key" | "cookies-file" | "social-oauth-secret";

let cachedRawSecret = "";
let cachedDerivedKey: Buffer | null = null;

function readRawEncryptionSecret(): string {
  return (process.env.CUTSO_ENCRYPTION_KEY || process.env.CUTSO_SECRET_KEY || "").trim();
}

export function hasPersistentSecretKey(): boolean {
  return Boolean((process.env.CUTSO_SECRET_KEY || "").trim());
}

export function hasCredentialEncryptionKey(): boolean {
  return Boolean(readRawEncryptionSecret());
}

function getDerivedKey(): Buffer | null {
  const raw = readRawEncryptionSecret();
  if (!raw) {
    cachedRawSecret = "";
    cachedDerivedKey = null;
    return null;
  }
  if (cachedDerivedKey && cachedRawSecret === raw) {
    return cachedDerivedKey;
  }
  const derived = Buffer.from(
    crypto.hkdfSync("sha256", Buffer.from(raw, "utf8"), HKDF_SALT, HKDF_INFO, 32)
  );
  cachedRawSecret = raw;
  cachedDerivedKey = derived;
  return derived;
}

export function isEncryptedSecret(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(CIPHER_PREFIX);
}

export function encryptSecret(plaintext: string, purpose: SecretPurpose): string {
  if (!plaintext) return plaintext;
  if (isEncryptedSecret(plaintext)) return plaintext;
  const key = getDerivedKey();
  if (!key) return plaintext;

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(purpose, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CIPHER_PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

export function decryptSecret(stored: string, purpose: SecretPurpose): string {
  if (!stored) return "";
  if (!isEncryptedSecret(stored)) return stored;

  const key = getDerivedKey();
  if (!key) {
    throw new Error(
      "Encrypted credential cannot be decrypted because CUTSO_SECRET_KEY (or CUTSO_ENCRYPTION_KEY) is not configured"
    );
  }

  const parts = stored.slice(CIPHER_PREFIX.length).split(":");
  if (parts.length !== 3 || !parts[0] || !parts[1]) {
    throw new Error("Stored credential has an invalid encrypted payload");
  }

  try {
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const ciphertext = Buffer.from(parts[2], "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(purpose, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(
      "Could not decrypt stored credential; verify CUTSO_SECRET_KEY (or CUTSO_ENCRYPTION_KEY) matches the key used to save it"
    );
  }
}

export function serializeAccountCredentials(creds: Record<string, string>): string {
  return encryptSecret(JSON.stringify(creds), "account-credentials");
}

export function parseAccountCredentials(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  const decrypted = decryptSecret(raw, "account-credentials");
  const parsed = JSON.parse(decrypted || "{}") as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export interface CredentialMigrationStats {
  accounts: number;
  userAiConfigs: number;
  serverAi: boolean;
  cookieFiles: number;
}

export function migratePlaintextCredentialsAtRest(): CredentialMigrationStats {
  const stats: CredentialMigrationStats = {
    accounts: 0,
    userAiConfigs: 0,
    serverAi: false,
    cookieFiles: 0,
  };
  if (!hasCredentialEncryptionKey()) return stats;

  transaction(() => {
    for (const acc of db.accounts.values()) {
      if (acc.credentials && !isEncryptedSecret(acc.credentials)) {
        acc.credentials = encryptSecret(acc.credentials, "account-credentials");
        db.accounts.update(acc);
        stats.accounts++;
      }
    }

    for (const cfg of db.userAiConfigs.values()) {
      if (cfg.api_key && !isEncryptedSecret(cfg.api_key)) {
        cfg.api_key = encryptSecret(cfg.api_key, "ai-api-key");
        db.userAiConfigs.update(cfg);
        stats.userAiConfigs++;
      }
    }

    const settings = db.siteSettings;
    if (settings?.default_ai?.api_key && !isEncryptedSecret(settings.default_ai.api_key)) {
      db.settings.set(1, {
        ...settings,
        default_ai: {
          ...settings.default_ai,
          api_key: encryptSecret(settings.default_ai.api_key, "ai-api-key"),
        },
      });
      stats.serverAi = true;
    }

    const latestSettings = db.siteSettings;
    if (latestSettings?.social_oauth_apps) {
      let appsChanged = false;
      const nextApps = { ...latestSettings.social_oauth_apps };
      for (const [provider, cfg] of Object.entries(nextApps)) {
        if (cfg?.client_secret && !isEncryptedSecret(cfg.client_secret)) {
          nextApps[provider as keyof typeof nextApps] = {
            ...cfg,
            client_secret: encryptSecret(cfg.client_secret, "social-oauth-secret"),
          };
          appsChanged = true;
        }
      }
      if (appsChanged) {
        db.settings.set(1, { ...latestSettings, social_oauth_apps: nextApps });
      }
    }
  });

  if (fs.existsSync(DATA_DIR)) {
    for (const entry of fs.readdirSync(DATA_DIR)) {
      if (entry !== "cookies_server.txt" && !/^cookies_u\d+\.txt$/.test(entry)) continue;
      const file = path.join(DATA_DIR, entry);
      const raw = fs.readFileSync(file, "utf8");
      if (!raw || isEncryptedSecret(raw)) continue;
      const encrypted = encryptSecret(raw, "cookies-file");
      const temp = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temp, encrypted, { encoding: "utf8", mode: 0o600, flag: "wx" });
        fs.renameSync(temp, file);
        stats.cookieFiles++;
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
  }

  return stats;
}
