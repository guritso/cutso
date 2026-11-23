import crypto from "node:crypto";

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
