import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, ensureDirs } from "./config.js";

export type UserRole = "admin" | "user";

export interface User {
  id: number;
  email: string;
  password_hash: string;
  role?: UserRole;
  created_at: number;
}

export interface ServerCookieMeta {
  cookie_count: number;
  domains: string[];
  updated_at: number;
}

export interface SiteSettings {
  allow_registration: boolean;
  server_cookies?: ServerCookieMeta | null;
}

export interface AnalysisOptions {
  trim_start?: number;
  trim_end?: number;
  focus?: string;
  custom_prompt?: string;
  min_len?: number;
  max_len?: number;
  max_clips?: number;
  mode?: "fill" | "blur";
  captions?: boolean;
  caption_style?: "yellow" | "white" | "violet";
  caption_size?: "sm" | "md" | "lg" | "xl";
  uppercase?: boolean;
  show_title?: boolean;
  title_position?: "top" | "center" | "bottom";
  title_duration?: "always" | "start";
  title_background?: "none" | "dark" | "accent";
  show_credits?: boolean;
  credits_text?: string;
  skip_transcription?: boolean;
  save_as_draft?: boolean;
}

export interface JobLogEntry {
  ts: number;
  step: "probe" | "download" | "transcribe" | "select" | "done" | "error";
  level: "info" | "warn" | "error";
  text: string;
}

export interface Video {
  id: string;
  user_id: number;
  source_url: string | null;
  title: string | null;
  author: string | null;
  duration: number | null;
  resolution: string | null;
  thumbnail_url: string | null;
  thumbnail_path: string | null;
  path: string | null;
  has_real_media: boolean;
  options: AnalysisOptions;
  status: string;
  analysis_engine?: "ai" | "gemini" | "mcp" | "heuristic" | "pending";
  ai_label?: string | null;
  error: string | null;
  error_detail?: string | null;
  /** Aviso não fatal (ex.: transcrição falhou mas o vídeo foi baixado). */
  warning?: string | null;
  logs?: JobLogEntry[];
  active_job_id?: string | null;
  pending_action?: "analyze_url" | "analyze_file" | "transcribe" | null;
  resume_stage?: "downloading" | "transcribing" | "selecting" | null;
  previous_status?: string | null;
  transcribe_language?: string | null;
  created_at: number;
}

export interface ClipRenderOptions {
  mode?: "fill" | "blur";
  crop_x?: number;
  captions?: boolean;
  caption_style?: "yellow" | "white" | "violet";
  caption_size?: "sm" | "md" | "lg" | "xl";
  uppercase?: boolean;
  show_title?: boolean;
  title_position?: "top" | "center" | "bottom";
  title_duration?: "always" | "start";
  title_background?: "none" | "dark" | "accent";
  show_credits?: boolean;
  credits_text?: string;
}

export interface Clip {
  id: string;
  video_id: string;
  title: string;
  description: string;
  hashtags: string;
  start: number;
  end: number;
  score: number;
  reason: string;
  options?: ClipRenderOptions;
  created_at: number;
}

export interface Render {
  id: string;
  clip_id: string;
  job_id?: string | null;
  path: string | null;
  options: string;
  status: string;
  error: string | null;
  size: number | null;
  duration: number | null;
  created_at: number;
}

export interface PostizChannel {
  id: string;
  name: string;
  identifier: string;
  profile?: string;
  picture?: string;
}

export interface Account {
  id: string;
  user_id: number;
  provider: string;
  network: string | null;
  label: string;
  credentials: string;
  channels?: PostizChannel[];
  created_at: number;
}

export interface Post {
  id: string;
  user_id: number;
  render_id: string;
  account_id: string;
  provider: string;
  network: string;
  channels?: Array<{ id: string; identifier: string; name: string }>;
  title: string;
  description: string;
  scheduled_at: number;
  status: string;
  result: string | null;
  error: string | null;
  created_at: number;
}

export interface Job {
  id: string;
  kind: string;
  payload: string;
  user_id: number | null;
  status: string;
  progress: number;
  message: string | null;
  error: string | null;
  error_detail?: string | null;
  logs?: JobLogEntry[];
  created_at: number;
  updated_at: number;
}

export interface TranscriptWord {
  w: string;
  start: number;
  end: number;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  words: TranscriptWord[];
}

export interface Transcript {
  language: string;
  duration: number;
  /**
   * youtube = legenda do YouTube (tentada primeiro em links do YouTube).
   * whisper = transcrição local do áudio (faster-whisper) usada quando não há legenda ou ao re-transcrever.
   * manual  = texto colado pelo usuário.
   * none    = sem transcrição.
   * "audio" e "gemini" existem só em dados antigos.
   */
  source?: "whisper" | "youtube" | "manual" | "none" | "gemini" | "audio";
  segments: TranscriptSegment[];
}

export interface McpToken {
  id: string;
  user_id: number;
  label: string;
  prefix: string;
  token_hash: string;
  last_used_at: number | null;
  created_at: number;
}

export interface McpSession {
  id: string;
  user_id: number;
  token_id: string | null;
  token_label: string;
  client_name: string;
  client_version: string;
  user_agent: string;
  last_tool: string | null;
  connected_at: number;
  last_seen: number;
}

export interface UserCookieMeta {
  user_id: number;
  cookie_count: number;
  domains: string[];
  updated_at: number;
}

export interface OAuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: string;
  client_secret_hash: string | null;
  created_at: number;
}

export interface OAuthRefreshToken {
  id: string;
  token_hash: string;
  user_id: number;
  client_id: string;
  client_name: string;
  mcp_token_id: string;
  scope: string;
  created_at: number;
  expires_at: number;
}

export type AiProviderId = "gemini" | "openai" | "anthropic" | "openrouter" | "custom";

export interface UserAiConfig {
  user_id: number;
  provider: AiProviderId;
  api_key: string;
  model: string;
  base_url?: string;
  updated_at: number;
}

export interface SessionRecord {
  token_hash: string;
  user_id: number;
  expires_at: number;
  created_at: number;
}

let nextUserId = 1;

export const db = {
  users: new Map<number, User>(),
  videos: new Map<string, Video>(),
  clips: new Map<string, Clip>(),
  renders: new Map<string, Render>(),
  accounts: new Map<string, Account>(),
  posts: new Map<string, Post>(),
  jobs: new Map<string, Job>(),
  transcripts: new Map<string, Transcript>(),
  mcpTokens: new Map<string, McpToken>(),
  mcpSessions: new Map<string, McpSession>(),
  userCookies: new Map<number, UserCookieMeta>(),
  userAiConfigs: new Map<number, UserAiConfig>(),
  sessions: new Map<string, SessionRecord>(),
  revokedTokens: new Map<string, number>(),
  oauthClients: new Map<string, OAuthClient>(),
  oauthRefreshTokens: new Map<string, OAuthRefreshToken>(),
  siteSettings: { allow_registration: true } as SiteSettings,
};

export function newId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

export function now(): number {
  return Date.now() / 1000;
}

export function allocUserId(): number {
  return nextUserId++;
}

interface StoreSnapshot {
  nextUserId: number;
  users: Array<[number, User]>;
  videos: Array<[string, Video]>;
  clips: Array<[string, Clip]>;
  renders: Array<[string, Render]>;
  accounts: Array<[string, Account]>;
  posts: Array<[string, Post]>;
  jobs?: Array<[string, Job]>;
  transcripts: Array<[string, Transcript]>;
  mcpTokens: Array<[string, McpToken]>;
  mcpSessions: Array<[string, McpSession]>;
  userCookies: Array<[number, UserCookieMeta]>;
  userAiConfigs: Array<[number, UserAiConfig]>;
  sessions: Array<[string, SessionRecord]>;
  revokedTokens?: Array<[string, number]>;
  oauthClients: Array<[string, OAuthClient]>;
  oauthRefreshTokens: Array<[string, OAuthRefreshToken]>;
  siteSettings?: Partial<SiteSettings>;
}

function storeFilePath(): string {
  return path.join(DATA_DIR, "store.json");
}

export function loadStore(): void {
  ensureDirs();
  const file = storeFilePath();
  if (!fs.existsSync(file)) return;
  try {
    const raw = fs.readFileSync(file, "utf-8");
    const data = JSON.parse(raw) as Partial<StoreSnapshot>;
    if (typeof data.nextUserId === "number" && data.nextUserId >= 1) {
      nextUserId = data.nextUserId;
    }
    if (Array.isArray(data.users)) {
      db.users = new Map(data.users);
    }
    if (data.siteSettings && typeof data.siteSettings === "object") {
      if (typeof data.siteSettings.allow_registration === "boolean") {
        db.siteSettings.allow_registration = data.siteSettings.allow_registration;
      }
      if (data.siteSettings.server_cookies && typeof data.siteSettings.server_cookies === "object") {
        db.siteSettings.server_cookies = data.siteSettings.server_cookies;
      } else if (data.siteSettings.server_cookies === null) {
        db.siteSettings.server_cookies = null;
      }
    }
    if (Array.isArray(data.jobs)) db.jobs = new Map(data.jobs);
    if (Array.isArray(data.videos)) {
      // Resumable in-progress videos keep their checkpoint status so boot recovery resumes them.
      db.videos = new Map(data.videos);
    }
    if (Array.isArray(data.clips)) db.clips = new Map(data.clips);
    if (Array.isArray(data.renders)) {
      // Queued/processing renders keep their status so boot recovery re-queues them cleanly.
      db.renders = new Map(data.renders);
    }
    if (Array.isArray(data.accounts)) db.accounts = new Map(data.accounts);
    if (Array.isArray(data.posts)) {
      db.posts = new Map(data.posts);
      for (const p of db.posts.values()) {
        if (p.status === "publishing") {
          p.status = "failed";
          p.error = "publish interrupted by server restart — verify before retrying";
        }
      }
    }
    if (Array.isArray(data.transcripts)) {
      db.transcripts = new Map(data.transcripts);
      // Versões antigas gravavam "Bloco de áudio N (Xs)" como se fosse fala real.
      for (const [vid, tr] of db.transcripts.entries()) {
        const fake =
          tr.source === "audio" &&
          tr.segments.length > 0 &&
          tr.segments.every((s) => /^Bloco de áudio \d+/.test(s.text));
        if (fake) {
          db.transcripts.set(vid, { language: "und", duration: tr.duration, source: "none", segments: [] });
        }
      }
    }
    if (Array.isArray(data.mcpTokens)) db.mcpTokens = new Map(data.mcpTokens);
    if (Array.isArray(data.mcpSessions)) db.mcpSessions = new Map(data.mcpSessions);
    if (Array.isArray(data.userCookies)) db.userCookies = new Map(data.userCookies);
    if (Array.isArray(data.userAiConfigs)) db.userAiConfigs = new Map(data.userAiConfigs);
    if (Array.isArray(data.sessions)) {
      const ts = now();
      db.sessions = new Map(
        data.sessions.filter(([, s]) => s && typeof s.expires_at === "number" && s.expires_at > ts)
      );
    }
    if (Array.isArray(data.revokedTokens)) {
      const ts = now();
      db.revokedTokens = new Map(
        data.revokedTokens.filter(([h, exp]) => typeof h === "string" && typeof exp === "number" && exp > ts)
      );
    }
    if (Array.isArray(data.oauthClients)) db.oauthClients = new Map(data.oauthClients);
    if (Array.isArray(data.oauthRefreshTokens)) db.oauthRefreshTokens = new Map(data.oauthRefreshTokens);

    // Ensure at least the first registered user is admin when migrating existing stores
    if (db.users.size > 0) {
      let hasAdmin = false;
      let firstUser: User | null = null;
      for (const u of db.users.values()) {
        if (u.role === "admin") hasAdmin = true;
        if (!firstUser || u.id < firstUser.id) firstUser = u;
      }
      let changed = false;
      if (!hasAdmin && firstUser) {
        firstUser.role = "admin";
        changed = true;
      }
      for (const u of db.users.values()) {
        if (u.role !== "admin" && u.role !== "user") {
          u.role = "user";
          changed = true;
        }
      }
      if (changed) saveStore();
    }
  } catch {
    // ignore corrupt snapshot
  }
}

export function saveStore(): void {
  try {
    ensureDirs();
    const allJobs = [...db.jobs.entries()];
    const activeJobs = allJobs.filter(([, j]) => j.status === "queued" || j.status === "running");
    const finishedJobs = allJobs
      .filter(([, j]) => j.status !== "queued" && j.status !== "running")
      .sort((a, b) => b[1].updated_at - a[1].updated_at)
      .slice(0, Math.max(0, 200 - activeJobs.length));

    const snapshot: StoreSnapshot = {
      nextUserId,
      users: [...db.users.entries()],
      videos: [...db.videos.entries()],
      clips: [...db.clips.entries()],
      renders: [...db.renders.entries()],
      accounts: [...db.accounts.entries()],
      posts: [...db.posts.entries()],
      jobs: [...activeJobs, ...finishedJobs],
      transcripts: [...db.transcripts.entries()],
      mcpTokens: [...db.mcpTokens.entries()],
      mcpSessions: [...db.mcpSessions.entries()],
      userCookies: [...db.userCookies.entries()],
      userAiConfigs: [...db.userAiConfigs.entries()],
      sessions: [...db.sessions.entries()],
      revokedTokens: [...db.revokedTokens.entries()],
      oauthClients: [...db.oauthClients.entries()],
      oauthRefreshTokens: [...db.oauthRefreshTokens.entries()],
      siteSettings: db.siteSettings,
    };
    const file = storeFilePath();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snapshot), "utf-8");
    fs.renameSync(tmp, file);
  } catch {
    // ignore persistence errors in read-only environments
  }
}
