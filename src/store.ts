import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { extractYouTubeId } from "./net.js";
import { DATA_DIR, ensureDirs } from "./config.js";
import { openDatabase, sql, Table, transaction } from "./database.js";
import type { User, Video, Clip, Render, Account, Post, Job, Transcript, McpToken, McpSession, UserCookieMeta, UserAiConfig, SessionRecord, OAuthClient, OAuthRefreshToken, SiteSettings } from "./models.js";
export type * from "./models.js";
export { transaction } from "./database.js";

const tables = {
  users: new Table<number, User>("users", "id",
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
     email TEXT NOT NULL UNIQUE,
     password_hash TEXT NOT NULL,
     role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin','paid','user')),
     created_at REAL NOT NULL,
     display_name TEXT,
     credentials_updated_at INTEGER`, { optional: "role display_name credentials_updated_at" }),
  videos: new Table<string, Video>("videos", "id",
    `id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL,
     source_url TEXT,
     youtube_id TEXT,
     title TEXT,
     author TEXT,
     duration REAL,
     resolution TEXT,
     thumbnail_url TEXT,
     thumbnail_path TEXT,
     path TEXT,
     has_real_media INTEGER NOT NULL,
     shareable_source INTEGER,
     audio_language TEXT,
     audio_selection TEXT,
     options TEXT NOT NULL,
     status TEXT NOT NULL,
     analysis_engine TEXT,
     ai_label TEXT,
     error TEXT,
     error_detail TEXT,
     warning TEXT,
     logs TEXT,
     active_job_id TEXT,
     pending_action TEXT,
     resume_stage TEXT,
     previous_status TEXT,
     transcribe_language TEXT,
     created_at REAL NOT NULL`, { json: "options logs", boolean: "has_real_media shareable_source", optional: "analysis_engine logs shareable_source youtube_id audio_language audio_selection" }),
  clips: new Table<string, Clip>("clips", "id",
    `id TEXT PRIMARY KEY,
     video_id TEXT NOT NULL,
     title TEXT NOT NULL,
     description TEXT NOT NULL,
     hashtags TEXT NOT NULL,
     start REAL NOT NULL,
     end REAL NOT NULL,
     score REAL NOT NULL,
     reason TEXT NOT NULL,
     options TEXT,
     layout TEXT,
     layout_key TEXT,
     created_at REAL NOT NULL`, { json: "options layout", optional: "options layout layout_key" }),
  renders: new Table<string, Render>("renders", "id",
    `id TEXT PRIMARY KEY,
     clip_id TEXT NOT NULL,
     job_id TEXT,
     path TEXT,
     options TEXT NOT NULL,
     status TEXT NOT NULL,
     error TEXT,
     size REAL,
     duration REAL,
     warnings TEXT,
     downloaded_at REAL,
     created_at REAL NOT NULL`, { json: "warnings", optional: "warnings downloaded_at" }),
  accounts: new Table<string, Account>("accounts", "id",
    `id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL,
     provider TEXT NOT NULL,
     network TEXT,
     label TEXT NOT NULL,
     credentials TEXT NOT NULL,
     channels TEXT,
     created_at REAL NOT NULL`, { json: "channels", optional: "channels" }),
  posts: new Table<string, Post>("posts", "id",
    `id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL,
     render_id TEXT NOT NULL,
     account_id TEXT NOT NULL,
     provider TEXT NOT NULL,
     network TEXT NOT NULL,
     channels TEXT,
     title TEXT NOT NULL,
     description TEXT NOT NULL,
     scheduled_at REAL NOT NULL,
     status TEXT NOT NULL,
     result TEXT,
     error TEXT,
     created_at REAL NOT NULL`, { json: "channels", optional: "channels" }),
  jobs: new Table<string, Job>("jobs", "id",
    `id TEXT PRIMARY KEY,
     kind TEXT NOT NULL,
     payload TEXT NOT NULL,
     user_id INTEGER,
     status TEXT NOT NULL,
     progress REAL NOT NULL,
     message TEXT,
     error TEXT,
     error_detail TEXT,
     logs TEXT,
     created_at REAL NOT NULL,
     updated_at REAL NOT NULL`, { json: "logs", optional: "logs" }),
  transcripts: new Table<string, Transcript>("transcripts", "video_id",
    `video_id TEXT PRIMARY KEY,
     language TEXT NOT NULL,
     duration REAL NOT NULL,
     source TEXT,
     segments TEXT NOT NULL,
     shareable INTEGER,
     caption_format TEXT`, { json: "segments", boolean: "shareable", optional: "source shareable caption_format", externalKey: true }),
  mcpTokens: new Table<string, McpToken>("mcp_tokens", "id",
    `id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL,
     label TEXT NOT NULL,
     prefix TEXT NOT NULL,
     token_hash TEXT NOT NULL,
     last_used_at REAL,
     created_at REAL NOT NULL,
     expires_at REAL,
     oauth_client_id TEXT,
     oauth_scope TEXT`, { optional: "expires_at oauth_client_id oauth_scope" }),
  mcpSessions: new Table<string, McpSession>("mcp_sessions", "id",
    `id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL,
     token_id TEXT,
     token_label TEXT NOT NULL,
     client_name TEXT NOT NULL,
     client_version TEXT NOT NULL,
     user_agent TEXT NOT NULL,
     last_tool TEXT,
     connected_at REAL NOT NULL,
     last_seen REAL NOT NULL`),
  userCookies: new Table<number, UserCookieMeta>("user_cookies", "user_id",
    `user_id INTEGER PRIMARY KEY,
     cookie_count INTEGER NOT NULL,
     domains TEXT NOT NULL,
     updated_at REAL NOT NULL`, { json: "domains" }),
  userAiConfigs: new Table<number, UserAiConfig>("user_ai_configs", "user_id",
    `user_id INTEGER PRIMARY KEY,
     provider TEXT NOT NULL,
     api_key TEXT NOT NULL,
     model TEXT NOT NULL,
     base_url TEXT,
     updated_at REAL NOT NULL`, { optional: "base_url" }),
  sessions: new Table<string, SessionRecord>("sessions", "token_hash",
    `token_hash TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL,
     expires_at REAL NOT NULL,
     created_at REAL NOT NULL`),
  oauthClients: new Table<string, OAuthClient>("oauth_clients", "client_id",
    `client_id TEXT PRIMARY KEY,
     client_name TEXT NOT NULL,
     redirect_uris TEXT NOT NULL,
     token_endpoint_auth_method TEXT NOT NULL,
     client_secret_hash TEXT,
     created_at REAL NOT NULL,
     scope TEXT,
     automatic_registration INTEGER,
     registration_expires_at REAL`, {
      json: "redirect_uris", boolean: "automatic_registration",
      optional: "scope automatic_registration registration_expires_at",
    }),
  oauthRefreshTokens: new Table<string, OAuthRefreshToken>("oauth_refresh_tokens", "id",
    `id TEXT PRIMARY KEY,
     token_hash TEXT NOT NULL,
     user_id INTEGER NOT NULL,
     client_id TEXT NOT NULL,
     client_name TEXT NOT NULL,
     mcp_token_id TEXT NOT NULL,
     scope TEXT NOT NULL,
     created_at REAL NOT NULL,
     expires_at REAL NOT NULL`),
  settings: new Table<number, SiteSettings>("site_settings", "id",
    "id INTEGER PRIMARY KEY, allow_registration INTEGER NOT NULL, server_cookies TEXT, concurrency TEXT, default_ai TEXT, smart_framing_engine TEXT, oauth_registration TEXT, social_oauth_apps TEXT",
    {
      json: "server_cookies concurrency default_ai oauth_registration social_oauth_apps",
      boolean: "allow_registration",
      optional: "server_cookies concurrency default_ai oauth_registration social_oauth_apps",
      externalKey: true,
    }),
  revocations: new Table<string, { expires_at: number }>("revoked_tokens", "token_hash",
    "token_hash TEXT PRIMARY KEY, expires_at REAL NOT NULL", { externalKey: true }),
};

export const db = {
  ...tables,
  get siteSettings(): SiteSettings { return tables.settings.get(1)!; },
  revokedTokens: {
    get(hash: string) { return tables.revocations.get(hash)?.expires_at; },
    set(hash: string, expires_at: number) { tables.revocations.set(hash, { expires_at }); },
  },
};

export function findOwnedClip(clipId: string, userId: number): Clip | undefined {
  const clip = db.clips.get(clipId);
  return clip && db.videos.get(clip.video_id)?.user_id === userId ? clip : undefined;
}

export function findOwnedRender(renderId: string, userId: number): Render | undefined {
  const render = db.renders.get(renderId);
  return render && findOwnedClip(render.clip_id, userId) ? render : undefined;
}

export function newId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

export function now(): number {
  return Date.now() / 1000;
}

export function pruneExpiredOAuthClients(timestamp: number): void {
  sql().prepare("DELETE FROM oauth_clients WHERE registration_expires_at <= ?").run(timestamp);
}

export function pruneExpiredSessions(timestamp: number): void {
  sql().prepare("DELETE FROM sessions WHERE expires_at <= ?").run(timestamp);
  sql().prepare("DELETE FROM revoked_tokens WHERE expires_at <= ?").run(timestamp);
}

export function getAdminUsersPage(requestedPage: number, search = "", role = "") {
  const pageSize = 50;
  const filters = [];
  const params = [];
  if (search) {
    filters.push("instr(lower(email), lower(?)) > 0");
    params.push(search);
  }
  if (role) {
    filters.push("role = ?");
    params.push(role);
  }
  const where = filters.length ? "WHERE " + filters.join(" AND ") : "";
  const { total } = sql().prepare(`SELECT COUNT(*) AS total FROM users ${where}`).get(...params) as { total: number };
  const totalUsers = where
    ? (sql().prepare("SELECT COUNT(*) AS total FROM users").get() as { total: number }).total
    : total;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const users = sql().prepare(`
    SELECT u.id, u.email, u.role, u.created_at,
      (SELECT COUNT(*) FROM videos WHERE user_id = u.id) AS videos_count,
      (SELECT COUNT(*) FROM accounts WHERE user_id = u.id) AS accounts_count
    FROM users AS u
    ${where}
    ORDER BY u.id
    LIMIT ? OFFSET ?
  `).all(...params, pageSize, (page - 1) * pageSize);
  return { users, total_users: totalUsers, users_pagination: { page, page_size: pageSize, total, total_pages: totalPages } };
}

export function insertUser(email: string, passwordHash: string): number {
  const result = sql().prepare(`INSERT INTO users (email, password_hash, role, created_at)
    SELECT ?, ?, CASE WHEN EXISTS (SELECT 1 FROM users) THEN 'user' ELSE 'admin' END, ?`)
    .run(email, passwordHash, now());
  return Number(result.lastInsertRowid);
}

export function claimScheduledPost(id: string): boolean {
  return sql().prepare("UPDATE posts SET status = 'publishing' WHERE id = ? AND status = 'scheduled' AND scheduled_at <= ?")
    .run(id, now()).changes === 1;
}

export function findEntityJob(kind: "analyze" | "render", id: string, activeOnly = false): Job | undefined {
  const field = kind === "analyze" ? "video_id" : "render_id";
  const active = activeOnly ? "AND status IN ('queued', 'running')" : "";
  const match = sql().prepare(`SELECT id FROM jobs WHERE kind = ? AND json_extract(payload, '$.${field}') = ?
    ${active} ORDER BY created_at DESC LIMIT 1`).get(kind, id);
  return match ? db.jobs.get(String(match.id)) : undefined;
}

function createUserRoleGuards(): void {
  sql().exec(`
    CREATE TRIGGER protect_admin_role BEFORE UPDATE OF role ON users
      WHEN OLD.role = 'admin' AND NEW.role <> 'admin'
        AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND id <> OLD.id)
      BEGIN SELECT RAISE(ABORT, 'At least one administrator is required'); END;
    CREATE TRIGGER protect_admin_account BEFORE DELETE ON users
      WHEN OLD.role = 'admin' AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND id <> OLD.id)
      BEGIN SELECT RAISE(ABORT, 'At least one administrator is required'); END;
  `);
}

function createSchema(): void {
  for (const table of Object.values(tables)) table.create();
  sql().exec(`
    CREATE INDEX videos_owner ON videos(user_id);
    CREATE INDEX clips_video ON clips(video_id);
    CREATE INDEX renders_clip ON renders(clip_id);
    CREATE INDEX accounts_owner ON accounts(user_id);
    CREATE INDEX posts_owner ON posts(user_id);
    CREATE INDEX posts_schedule ON posts(status, scheduled_at);
    CREATE INDEX jobs_video ON jobs(kind, json_extract(payload, '$.video_id'), created_at DESC);
    CREATE INDEX jobs_render ON jobs(kind, json_extract(payload, '$.render_id'), created_at DESC);
    CREATE INDEX jobs_status ON jobs(status, updated_at);
    CREATE INDEX sessions_expiration ON sessions(expires_at);
    CREATE INDEX revoked_tokens_expiration ON revoked_tokens(expires_at);
    CREATE INDEX mcp_tokens_hash ON mcp_tokens(token_hash);
    CREATE INDEX refresh_tokens_hash ON oauth_refresh_tokens(token_hash);
    CREATE INDEX oauth_client_registration_expiry ON oauth_clients(registration_expires_at) WHERE registration_expires_at IS NOT NULL;
  `);
  createUserRoleGuards();
  tables.settings.set(1, { allow_registration: true });
}

function importLegacy(file: string): void {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || !Array.isArray(data.users)) throw new Error();
  } catch {
    throw new Error("Cannot read legacy store: expected a snapshot with a users collection");
  }

  for (const [name, table] of Object.entries(tables)) {
    if (name === "settings") continue;
    const source = name === "revocations" ? "revokedTokens" : name;
    const entries = data[source];
    if (entries === undefined) continue;
    try {
      if (!Array.isArray(entries)) throw new Error();
      for (const entry of entries) {
        if (!Array.isArray(entry) || entry.length !== 2) throw new Error();
        const [key, raw] = entry;
        const numeric = ["users", "userAiConfigs", "userCookies"].includes(name);
        if (numeric ? !(Number.isSafeInteger(key) && key > 0) : !(typeof key === "string" && key.length)) throw new Error();
        const record = name === "revocations" ? { expires_at: raw } : raw;
        if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error();
        if (name === "users" && record.role !== "admin" && record.role !== "paid") record.role = "user";
        if (name === "transcripts") {
          if (!Array.isArray(record.segments)) throw new Error();
          if (record.source === "audio" && record.segments.length &&
              record.segments.every((s: { text: string }) => /^Bloco de áudio \d+/.test(s.text))) {
            record.language = "und";
            record.source = "none";
            record.segments = [];
            record.duration ||= 0;
          }
        }
        (table as Table<string | number, object>).set(key, record);
      }
      if (table.size !== entries.length) throw new Error();
    } catch {
      throw new Error(`Cannot import legacy collection: ${source}`);
    }
  }
  if (data.siteSettings !== undefined) {
    const settings = data.siteSettings as SiteSettings;
    if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
      (settings.allow_registration !== undefined && typeof settings.allow_registration !== "boolean")) {
      throw new Error("Cannot import legacy collection: siteSettings");
    }
    db.settings.set(1, { ...settings, allow_registration: settings.allow_registration ?? true });
  }
  sql().exec(`UPDATE users SET role = 'admin' WHERE id = (SELECT min(id) FROM users)
    AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin')`);
  if (data.nextUserId !== undefined) {
    const next = data.nextUserId;
    if (typeof next !== "number" || !Number.isSafeInteger(next) || next < 1) throw new Error("Invalid legacy user sequence");
    sql().prepare("INSERT INTO sqlite_sequence(name, seq) SELECT 'users', 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'users')").run();
    sql().prepare("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'users'").run(next - 1);
  }
}

function backfillYouTubeIds(): void {
  const update = sql().prepare("UPDATE videos SET youtube_id = ? WHERE id = ?");
  for (const video of sql().prepare("SELECT id, source_url FROM videos WHERE source_url IS NOT NULL").all()) {
    const id = extractYouTubeId(String(video.source_url));
    if (id) update.run(id, video.id);
  }
}

function expireLegacyOAuthTokens(): void {
  // Older OAuth access tokens had no expiration and were always issued with refresh tokens.
  sql().exec(`UPDATE mcp_tokens SET expires_at = 0
    WHERE oauth_client_id IS NULL AND (substr(label, 1, 7) = 'OAuth: ' OR id IN (
      SELECT mcp_token_id FROM oauth_refresh_tokens
    ))`);
}

function initializeDatabase(file: string): void {
  // Publish a fully committed database. A crash during import leaves the source intact.
  const temporary = file + "." + crypto.randomUUID() + ".tmp";
  fs.closeSync(fs.openSync(temporary, "wx", 0o600));
  try {
    const connection = openDatabase(temporary);
    try {
      transaction(() => {
        createSchema();
        const legacy = path.join(DATA_DIR, "store.json");
        if (fs.statSync(legacy, { throwIfNoEntry: false })) importLegacy(legacy);
        backfillYouTubeIds();
        expireLegacyOAuthTokens();
        connection.exec("PRAGMA user_version = 14");
      });
    } finally {
      connection.close();
    }
    try {
      fs.linkSync(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    fs.unlinkSync(temporary);
  }
}

export function recordRenderDownload(renderId: string): void {
  sql().prepare("UPDATE renders SET downloaded_at = ? WHERE id = ? AND downloaded_at IS NULL")
    .run(now(), renderId);
}

export function loadStore(): void {
  ensureDirs();
  const file = path.join(DATA_DIR, "cutso.sqlite");
  if (!fs.statSync(file, { throwIfNoEntry: false })) initializeDatabase(file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX permissions.
  }
  const connection = openDatabase(file);
  try {
    if (connection.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") {
      throw new Error("SQLite database integrity check failed");
    }
    transaction(() => {
      const version = connection.prepare("PRAGMA user_version").get()!.user_version;
      if (version === 1) {
        connection.exec(`ALTER TABLE clips ADD COLUMN layout TEXT;
          ALTER TABLE clips ADD COLUMN layout_key TEXT;
          ALTER TABLE renders ADD COLUMN warnings TEXT;
          ALTER TABLE site_settings ADD COLUMN concurrency TEXT;
          ALTER TABLE site_settings ADD COLUMN default_ai TEXT;
          PRAGMA user_version = 3;`);
      } else if (version === 2) {
        connection.exec(`ALTER TABLE site_settings ADD COLUMN concurrency TEXT;
          ALTER TABLE site_settings ADD COLUMN default_ai TEXT;
          PRAGMA user_version = 3;`);
      } else if (version !== 3 && version !== 4 && version !== 5 && version !== 6 && version !== 7 && version !== 8 && version !== 9 && version !== 10 && version !== 11 && version !== 12 && version !== 13 && version !== 14) {
        throw new Error("Unsupported or damaged database schema");
      }
      if (Number(version) < 4) {
        connection.exec(`ALTER TABLE users ADD COLUMN display_name TEXT;
          ALTER TABLE users ADD COLUMN credentials_updated_at INTEGER;
          PRAGMA user_version = 4;`);
      }
      if (Number(version) < 5) {
        connection.exec(`
          CREATE TABLE users_v5 (${tables.users.definition}) STRICT;
          INSERT INTO users_v5 (id, email, password_hash, role, created_at, display_name, credentials_updated_at)
            SELECT id, email, password_hash, role, created_at, display_name, credentials_updated_at FROM users;
          INSERT INTO sqlite_sequence (name, seq)
            SELECT 'users_v5', seq FROM sqlite_sequence WHERE name = 'users'
              AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'users_v5');
          UPDATE sqlite_sequence
            SET seq = max(seq, coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'users'), 0))
            WHERE name = 'users_v5';
          DROP TABLE users;
          ALTER TABLE users_v5 RENAME TO users;
          PRAGMA user_version = 5;
        `);
        createUserRoleGuards();
      }
      if (Number(version) < 6) {
        connection.exec(`ALTER TABLE site_settings ADD COLUMN smart_framing_engine TEXT;
          PRAGMA user_version = 6;`);
      }
      if (Number(version) < 7) {
        connection.exec(`ALTER TABLE videos ADD COLUMN shareable_source INTEGER;
          PRAGMA user_version = 7;`);
      }
      if (Number(version) < 8) {
        connection.exec("ALTER TABLE videos ADD COLUMN youtube_id TEXT");
        connection.exec("ALTER TABLE transcripts ADD COLUMN shareable INTEGER");
        backfillYouTubeIds();
        connection.exec("PRAGMA user_version = 8");
      }
      if (Number(version) < 9) {
        connection.exec(`ALTER TABLE mcp_tokens ADD COLUMN expires_at REAL;
          ALTER TABLE mcp_tokens ADD COLUMN oauth_client_id TEXT;
          ALTER TABLE mcp_tokens ADD COLUMN oauth_scope TEXT;
          ALTER TABLE oauth_clients ADD COLUMN scope TEXT;`);
        expireLegacyOAuthTokens();
        connection.exec("PRAGMA user_version = 9");
      }
      if (Number(version) < 10) {
        connection.exec(`ALTER TABLE site_settings ADD COLUMN oauth_registration TEXT;
          ALTER TABLE oauth_clients ADD COLUMN automatic_registration INTEGER;
          ALTER TABLE oauth_clients ADD COLUMN registration_expires_at REAL;
          CREATE INDEX oauth_client_registration_expiry ON oauth_clients(registration_expires_at)
            WHERE registration_expires_at IS NOT NULL;
          PRAGMA user_version = 10;`);
      }
      if (Number(version) < 11) {
        connection.exec(`ALTER TABLE renders ADD COLUMN downloaded_at REAL;
          PRAGMA user_version = 11;`);
      }
      if (Number(version) < 12) {
        connection.exec(`ALTER TABLE videos ADD COLUMN audio_language TEXT;
          ALTER TABLE videos ADD COLUMN audio_selection TEXT;
          PRAGMA user_version = 12;`);
      }
      if (Number(version) < 13) {
        connection.exec(`ALTER TABLE transcripts ADD COLUMN caption_format TEXT;
          PRAGMA user_version = 13;`);
      }
      if (Number(version) < 14) {
        const cols = connection.prepare("PRAGMA table_info(site_settings)").all() as Array<{ name?: string }>;
        if (!cols.some((col) => col.name === "social_oauth_apps")) {
          connection.exec(`ALTER TABLE site_settings ADD COLUMN social_oauth_apps TEXT;`);
        }
        connection.exec(`PRAGMA user_version = 14;`);
      }
      pruneExpiredOAuthClients(now());
      connection.exec("CREATE INDEX IF NOT EXISTS videos_source_url ON videos(source_url)");
      connection.exec("CREATE INDEX IF NOT EXISTS videos_youtube_id ON videos(youtube_id)");
      pruneExpiredSessions(now());
      connection.exec(`UPDATE posts SET status = 'failed',
        error = 'publish interrupted by server restart — verify before retrying'
        WHERE status = 'publishing' AND NOT CASE WHEN json_valid(result)
          THEN json_extract(result, '$.pending') IS 1 ELSE 0 END;
        DELETE FROM jobs WHERE status NOT IN ('queued', 'running') AND id NOT IN (
          SELECT id FROM jobs WHERE status NOT IN ('queued', 'running') ORDER BY updated_at DESC
          LIMIT max(0, 200 - (SELECT count(*) FROM jobs WHERE status IN ('queued', 'running')))
        );`);
    });
  } catch (error) {
    connection.close();
    throw error;
  }
}
