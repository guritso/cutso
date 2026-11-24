import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, ensureDirs } from "./config.js";

export interface User {
  id: number;
  email: string;
  password_hash: string;
  created_at: number;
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
  uppercase?: boolean;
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
  error: string | null;
  created_at: number;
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
  created_at: number;
}

export interface Render {
  id: string;
  clip_id: string;
  path: string | null;
  options: string;
  status: string;
  error: string | null;
  size: number | null;
  duration: number | null;
  created_at: number;
}

export interface Account {
  id: string;
  user_id: number;
  provider: string;
  network: string | null;
  label: string;
  credentials: string;
  created_at: number;
}

export interface Post {
  id: string;
  user_id: number;
  render_id: string;
  account_id: string;
  provider: string;
  network: string;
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
  segments: TranscriptSegment[];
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
  transcripts: Array<[string, Transcript]>;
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
    if (Array.isArray(data.users)) db.users = new Map(data.users);
    if (Array.isArray(data.videos)) {
      db.videos = new Map(data.videos);
      for (const v of db.videos.values()) {
        if (!["ready", "failed"].includes(v.status)) {
          v.status = "failed";
          v.error = "processamento interrompido ao reiniciar o servidor";
        }
      }
    }
    if (Array.isArray(data.clips)) db.clips = new Map(data.clips);
    if (Array.isArray(data.renders)) {
      db.renders = new Map(data.renders);
      for (const r of db.renders.values()) {
        if (!["completed", "failed"].includes(r.status)) {
          r.status = "failed";
          r.error = "render interrompido ao reiniciar o servidor";
        }
      }
    }
    if (Array.isArray(data.accounts)) db.accounts = new Map(data.accounts);
    if (Array.isArray(data.posts)) db.posts = new Map(data.posts);
    if (Array.isArray(data.transcripts)) db.transcripts = new Map(data.transcripts);
  } catch {
    // ignore corrupt snapshot
  }
}

export function saveStore(): void {
  try {
    ensureDirs();
    const snapshot: StoreSnapshot = {
      nextUserId,
      users: [...db.users.entries()],
      videos: [...db.videos.entries()],
      clips: [...db.clips.entries()],
      renders: [...db.renders.entries()],
      accounts: [...db.accounts.entries()],
      posts: [...db.posts.entries()],
      transcripts: [...db.transcripts.entries()],
    };
    const file = storeFilePath();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snapshot), "utf-8");
    fs.renameSync(tmp, file);
  } catch {
    // ignore persistence errors in read-only environments
  }
}
