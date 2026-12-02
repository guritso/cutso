import { onCommit } from "./database.js";
import crypto from "node:crypto";
import type { Express, Request, Response } from "express";
import * as auth from "./auth.js";
import { getUserAiPublicInfo, isAiConfigured } from "./ai.js";
import * as services from "./services.js";
import { matchesCaptionLanguage, pendingCaptionWarning, transcriptRevision, translatedTranscript } from "./captionLanguage.js";
import { getProvider, resolvePostChannels } from "./providers.js";
import { updateScheduledPosts } from "./posts.js";
import { parseAccountCredentials, serializeAccountCredentials } from "./secrets.js";
import { db, findOwnedClip, findOwnedRender, newId, now, transaction, type AnalysisOptions, type McpSession } from "./store.js";

function sha256(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function createMcpToken(
  userId: number,
  label: string,
  oauth?: { clientId: string; scope: string; expiresAt: number }
): {
  id: string;
  label: string;
  prefix: string;
  token: string;
  created_at: number;
} {
  const raw = `ctm_${crypto.randomBytes(20).toString("hex")}`;
  const id = newId();
  const created_at = now();
  const prefix = `${raw.slice(0, 10)}...${raw.slice(-4)}`;
  db.mcpTokens.set(id, {
    id,
    user_id: userId,
    label: label.trim().slice(0, 60) || "MCP Client",
    prefix,
    token_hash: sha256(raw),
    last_used_at: null,
    created_at,
    ...(oauth ? { expires_at: oauth.expiresAt, oauth_client_id: oauth.clientId, oauth_scope: oauth.scope } : {}),
  });
  return { id, label: db.mcpTokens.get(id)!.label, prefix, token: raw, created_at };
}

export function listMcpTokens(userId: number) {
  return [...db.mcpTokens.values()]
    .filter((t) => t.user_id === userId)
    .sort((a, b) => b.created_at - a.created_at)
    .map(({ id, label, prefix, last_used_at, created_at }) => ({
      id,
      label,
      prefix,
      last_used_at,
      created_at,
    }));
}

const sessionAliases = new Map<string, string>();

function normalizeMcpClientKey(
  userId: number,
  tokenId: string | null,
  tokenLabel: string,
  clientName: string
): string {
  const tokPart = tokenId || `label:${String(tokenLabel || "Web Session").trim().toLowerCase()}`;
  const cliPart = String(clientName || "MCP Client").trim().toLowerCase();
  return `${userId}::${tokPart}::${cliPart}`;
}

function purgeSessionState(sessionId: string): void {
  db.mcpSessions.delete(sessionId);
  onCommit(() => {
    sessionToolsHash.delete(sessionId);
    for (const [alias, target] of sessionAliases.entries()) {
      if (alias === sessionId || target === sessionId) {
        sessionAliases.delete(alias);
      }
    }
    for (const [streamId, entry] of sseStreams.entries()) {
      if (entry.sessionId === sessionId) {
        try {
          entry.res.end();
        } catch {
          // ignore closed stream
        }
        sseStreams.delete(streamId);
      }
    }
  });
}

function resolveSessionId(rawSid: string): string {
  let cur = rawSid;
  for (let i = 0; i < 6; i++) {
    const next = sessionAliases.get(cur);
    if (!next || next === cur) break;
    cur = next;
  }
  return cur;
}

function aliasSessionId(oldSid: string, newSid: string): void {
  if (!oldSid || !newSid || oldSid === newSid) return;
  sessionAliases.set(oldSid, newSid);
  for (const [k, v] of sessionAliases.entries()) {
    if (v === oldSid) sessionAliases.set(k, newSid);
  }
  for (const entry of sseStreams.values()) {
    if (entry.sessionId === oldSid) {
      entry.sessionId = newSid;
    }
  }
  sessionToolsHash.delete(oldSid);
}

function cleanupUserMcpSessions(userId?: number): boolean {
  let changed = false;

  // 1) Remove orphaned sessions tied to deleted/rotated tokens
  for (const [sid, sess] of [...db.mcpSessions.entries()]) {
    if (userId !== undefined && sess.user_id !== userId) continue;
    if (sess.token_id && sess.token_id !== "env" && !db.mcpTokens.has(sess.token_id)) {
      purgeSessionState(sid);
      changed = true;
    }
  }

  // 2) Deduplicate sessions by (user_id, token_id/label, client_name), keeping newest last_seen
  const grouped = new Map<string, McpSession[]>();
  for (const sess of db.mcpSessions.values()) {
    if (userId !== undefined && sess.user_id !== userId) continue;
    const key = normalizeMcpClientKey(sess.user_id, sess.token_id, sess.token_label, sess.client_name);
    const list = grouped.get(key) || [];
    list.push(sess);
    grouped.set(key, list);
  }
  for (const list of grouped.values()) {
    if (list.length <= 1) continue;
    list.sort((a, b) => b.last_seen - a.last_seen || b.connected_at - a.connected_at);
    const keeper = list[0];
    const earliestConnected = Math.min(...list.map((s) => s.connected_at || keeper.connected_at));
    keeper.connected_at = earliestConnected;
    db.mcpSessions.update(keeper);
    for (let i = 1; i < list.length; i++) {
      const dup = list[i];
      db.mcpSessions.delete(dup.id);
      onCommit(() => aliasSessionId(dup.id, keeper.id));
      changed = true;
    }
  }

  if (sessionAliases.size > 1000) {
    const excess = [...sessionAliases.keys()].slice(0, sessionAliases.size - 1000);
    for (const k of excess) sessionAliases.delete(k);
  }

  return changed;
}

export function revokeMcpToken(userId: number, tokenId: string): boolean {
  const tok = db.mcpTokens.get(tokenId);
  if (!tok || tok.user_id !== userId) return false;
  return transaction(() => {
    db.mcpTokens.delete(tokenId);
    for (const [sid, sess] of [...db.mcpSessions.entries()]) {
      if (sess.user_id === userId && sess.token_id === tokenId) {
        purgeSessionState(sid);
      }
    }
    for (const [rid, rt] of db.oauthRefreshTokens.entries()) {
      if (rt.user_id === userId && rt.mcp_token_id === tokenId) {
        db.oauthRefreshTokens.delete(rid);
      }
    }
    return true;
  });
}

export function listMcpSessions(userId: number): McpSession[] {
  transaction(() => cleanupUserMcpSessions(userId));
  return [...db.mcpSessions.values()]
    .filter((s) => s.user_id === userId)
    .sort((a, b) => b.last_seen - a.last_seen);
}

export function disconnectMcpSession(userId: number, sessionId: string): boolean {
  const resolved = resolveSessionId(sessionId);
  const sess = db.mcpSessions.get(resolved) || db.mcpSessions.get(sessionId);
  if (!sess || sess.user_id !== userId) return false;
  purgeSessionState(sess.id);
  if (resolved !== sessionId) purgeSessionState(sessionId);
  return true;
}

interface McpAuthContext {
  userId: number;
  tokenId: string | null;
  tokenLabel: string;
  oauthScope?: string[];
}

function authenticateMcpRequest(req: Request): McpAuthContext | null {
  const authHeader = req.headers.authorization;
  const bearer =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
  const queryTok = typeof req.query.token === "string" ? req.query.token.trim() : "";
  const headerTok = typeof req.headers["x-mcp-token"] === "string" ? req.headers["x-mcp-token"].trim() : "";
  const raw = bearer || headerTok || queryTok;
  if (!raw) return null;

  const hash = sha256(raw);
  for (const tok of db.mcpTokens.where("token_hash", hash)) {
    if (safeEqual(tok.token_hash, hash)) {
      if ((tok.expires_at !== undefined && tok.expires_at <= now()) ||
          (tok.oauth_client_id && !db.oauthClients.has(tok.oauth_client_id))) return null;
      tok.last_used_at = now();
      db.mcpTokens.update(tok);
      return {
        userId: tok.user_id, tokenId: tok.id, tokenLabel: tok.label,
        oauthScope: tok.oauth_scope?.split(" "),
      };
    }
  }

  const envTok = process.env.CUTSO_MCP_TOKEN?.trim();
  if (envTok && safeEqual(raw, envTok)) {
    const firstUser = [...db.users.values()].sort((a, b) => a.id - b.id)[0];
    if (firstUser) {
      return { userId: firstUser.id, tokenId: "env", tokenLabel: "CUTSO_MCP_TOKEN (.env)" };
    }
  }

  const sessionUid = auth.readToken(raw);
  if (sessionUid !== null) {
    return { userId: sessionUid, tokenId: null, tokenLabel: "Web Session" };
  }

  return null;
}

const UI_PANEL_URI = "ui://cutso/panel";
const UI_MIME_TYPE = "text/html;profile=mcp-app";
const UI_TOOL_META = { ui: { resourceUri: UI_PANEL_URI } };
const RELATED_TASK_META_KEY = "io.modelcontextprotocol/related-task";

type McpTaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

interface McpTaskRecord {
  taskId: string;
  userId: number;
  toolName: string;
  jobId?: string;
  videoId?: string;
  renderId?: string;
  reqOrigin?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttl: number | null;
  pollInterval: number;
  cancelled: boolean;
  directResult?: Record<string, unknown>;
  directError?: string;
}

const mcpTasks = new Map<string, McpTaskRecord>();

function pruneExpiredTasks(): void {
  const ts = Date.now();
  for (const [id, rec] of mcpTasks.entries()) {
    if (rec.ttl !== null && rec.ttl > 0) {
      const createdMs = Date.parse(rec.createdAt);
      if (Number.isFinite(createdMs) && ts - createdMs > rec.ttl + 60_000) {
        mcpTasks.delete(id);
      }
    }
  }
  if (mcpTasks.size > 500) {
    const oldest = [...mcpTasks.keys()].slice(0, mcpTasks.size - 500);
    for (const k of oldest) mcpTasks.delete(k);
  }
}

function resolveUserTaskRecord(uid: number, taskId: string, reqOrigin?: string): McpTaskRecord {
  pruneExpiredTasks();
  const existing = mcpTasks.get(taskId);
  if (existing) {
    if (existing.userId !== uid) throw new Error("task not found");
    if (reqOrigin) existing.reqOrigin = reqOrigin;
    return existing;
  }
  const job = db.jobs.get(taskId);
  if (job && job.user_id === uid) {
    let payload: { video_id?: string; render_id?: string } = {};
    try {
      payload = JSON.parse(job.payload || "{}") as { video_id?: string; render_id?: string };
    } catch {
      // ignore
    }
    return {
      taskId: job.id,
      userId: uid,
      toolName: job.kind === "render" ? "render_clip" : "add_video_url",
      jobId: job.id,
      videoId: payload.video_id,
      renderId: payload.render_id,
      reqOrigin,
      createdAt: new Date(job.created_at * 1000).toISOString(),
      lastUpdatedAt: new Date(job.updated_at * 1000).toISOString(),
      ttl: 3_600_000,
      pollInterval: 3000,
      cancelled: false,
    };
  }
  throw new Error("MCP task not found");
}

function inspectMcpTaskState(rec: McpTaskRecord): {
  task: {
    taskId: string;
    status: McpTaskStatus;
    statusMessage: string;
    createdAt: string;
    lastUpdatedAt: string;
    ttl: number | null;
    pollInterval: number;
  };
  progress: number;
  estimated_remaining_seconds: number | null;
  snapshot?: Record<string, unknown>;
} {
  if (rec.cancelled) {
    return {
      task: {
        taskId: rec.taskId,
        status: "cancelled",
        statusMessage: "task cancelled by client",
        createdAt: rec.createdAt,
        lastUpdatedAt: rec.lastUpdatedAt,
        ttl: rec.ttl,
        pollInterval: rec.pollInterval,
      },
      progress: 0,
      estimated_remaining_seconds: 0,
    };
  }

  if (rec.directError) {
    return {
      task: {
        taskId: rec.taskId,
        status: "failed",
        statusMessage: rec.directError,
        createdAt: rec.createdAt,
        lastUpdatedAt: rec.lastUpdatedAt,
        ttl: rec.ttl,
        pollInterval: rec.pollInterval,
      },
      progress: 0,
      estimated_remaining_seconds: 0,
    };
  }

  if (rec.directResult && !rec.jobId) {
    return {
      task: {
        taskId: rec.taskId,
        status: "completed",
        statusMessage: "completed (100%)",
        createdAt: rec.createdAt,
        lastUpdatedAt: rec.lastUpdatedAt,
        ttl: rec.ttl,
        pollInterval: rec.pollInterval,
      },
      progress: 100,
      estimated_remaining_seconds: 0,
      snapshot: rec.directResult,
    };
  }

  if (rec.jobId && db.jobs.has(rec.jobId)) {
    const snap = services.getJobSnapshot(rec.jobId, rec.userId, rec.reqOrigin);
    const completed = Boolean(snap.completed);
    const failed = snap.status === "failed" || (snap.video as { status?: string } | undefined)?.status === "failed" || (snap.render as { status?: string } | undefined)?.status === "failed";
    const status: McpTaskStatus = failed ? "failed" : completed ? "completed" : "working";
    const progress = Number(snap.progress ?? (completed ? 100 : 10));
    const eta = typeof snap.estimated_remaining_seconds === "number" ? snap.estimated_remaining_seconds : null;
    const msgBase = String(snap.error || snap.message || (status === "completed" ? "completed" : "processing"));
    const etaSuffix = !completed && eta && eta > 0 ? ` · ~${eta}s remaining` : "";
    rec.lastUpdatedAt = new Date((Number(snap.updated_at) || now()) * 1000).toISOString();
    return {
      task: {
        taskId: rec.taskId,
        status,
        statusMessage: `${msgBase} (${progress}%)${etaSuffix}`,
        createdAt: rec.createdAt,
        lastUpdatedAt: rec.lastUpdatedAt,
        ttl: rec.ttl,
        pollInterval: rec.pollInterval,
      },
      progress,
      estimated_remaining_seconds: eta,
      snapshot: snap,
    };
  }

  return {
    task: {
      taskId: rec.taskId,
      status: "failed",
      statusMessage: "task expired or not found",
      createdAt: rec.createdAt,
      lastUpdatedAt: rec.lastUpdatedAt,
      ttl: rec.ttl,
      pollInterval: rec.pollInterval,
    },
    progress: 0,
    estimated_remaining_seconds: 0,
  };
}

const MCP_TOOLS = [
  {
    name: "list_drafts",
    description:
      "Lists videos saved as drafts (selection='manual' / save_as_draft). Includes videos still downloading or transcribing (check status; only videos with ready_for_clips=true can accept saved/generated clips), along with duration, focus, and style settings.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "list_videos",
    description:
      "Lists workspace videos. Hides 'failed' videos by default (pass status='failed' or include_failed=true to include them).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["queued", "downloading", "transcribing", "selecting", "draft", "ready", "failed"],
          description: "Optional status filter (queued, downloading, transcribing, selecting, draft, ready, failed).",
        },
        include_failed: {
          type: "boolean",
          description: "If true, includes 'failed' videos when 'status' is omitted (default: false).",
        },
      },
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "get_video_config_and_transcript",
    description:
      "Fetches video metadata, active analysis_engine, settings (trim_start, trim_end, focus, min_len, max_len, auto_render_on_ai, smart_framing, mode, caption_style, caption_position, caption_size, show_title, title_position, title_duration, title_background, show_credits, skip_transcription, force_whisper), queue info, warnings, and the full timestamped transcript.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "Video or draft ID." },
        sort: {
          type: "string",
          enum: ["score", "chronological"],
          description: "Sort order for existing_clips: 'score' (default) or 'chronological'.",
        },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "add_video_url",
    description:
      "Imports a video URL (YouTube or direct MP4). Use selection='manual' (safe default — saves as draft without calling AI so you can curate clips via save_ai_clips) or selection='ai' to automatically select clips after transcription. Returns job_id and video_id; optionally pass wait_seconds (1-60) or monitor via wait_for_video / get_job_status / MCP Tasks.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Video http(s) URL." },
        selection: {
          type: "string",
          enum: ["manual", "ai"],
          description: "Clip selection mode: 'manual' (safe default: saves draft for MCP without calling AI) or 'ai' (triggers automatic clip selection after transcription).",
        },
        save_as_draft: {
          type: "boolean",
          description: "Legacy parameter (prefer 'selection'): true equals selection='manual' (default) and false equals selection='ai'.",
        },
        skip_transcription: { type: "boolean", description: "If true, skips audio transcription (ideal for speech-free videos)." },
        force_whisper: { type: "boolean", description: "Use local Whisper word timestamps instead of YouTube or embedded captions. Cannot be combined with skip_transcription." },
        auto_render_on_ai: { type: "boolean", description: "If true (only applies when selection='ai'), automatically queues 9:16 renders for all selected clips when AI selection succeeds." },
        trim_start: { type: "number", minimum: 0, description: "Optional start timestamp in seconds to restrict clip analysis/extraction." },
        trim_end: { type: "number", exclusiveMinimum: 0, description: "Optional end timestamp in seconds (must be > trim_start) to restrict clip analysis/extraction." },
        focus: { type: "string", enum: ["viral", "humor", "podcast", "dicas", "polemicas", "custom"] },
        custom_prompt: { type: "string" },
        min_len: { type: "number", description: "Minimum clip duration in seconds (5 to 600; must be <= max_len)." },
        max_len: { type: "number", description: "Maximum clip duration in seconds (5 to 600; must be >= min_len)." },
        max_clips: { type: "number", description: "Maximum number of clips (integer 1 to 20)." },
        mode: { type: "string", enum: ["fill", "blur"] },
        smart_framing: { type: "string", enum: ["off", "auto"], description: "Optional automatic face framing. Defaults to the inherited setting or off." },
        face_min_height: { type: "number", exclusiveMinimum: 0, maximum: 1, description: "Minimum face height as a fraction of the frame. Default 0.1." },
        min_segment: { type: "number", exclusiveMinimum: 0, description: "Minimum automatic layout segment duration in seconds. Default 2." },
        captions: { type: "boolean" },
        caption_language: { type: "string", description: "Preferred YouTube audio and caption language. Omit for original audio and captions. If translation is pending, read get_video_config_and_transcript, translate each segment, then call save_caption_translation before rendering." },
        caption_style: { type: "string", enum: ["yellow", "white", "violet"] },
        caption_position: { type: "string", enum: ["auto", "bottom", "center"] },
        caption_size: { type: "string", enum: ["sm", "md", "lg", "xl"] },
        uppercase: { type: "boolean" },
        show_title: { type: "boolean", description: "Burn the clip title onto the rendered video." },
        title_position: { type: "string", enum: ["top", "center", "bottom"], description: "Vertical position of the burned-in title." },
        title_duration: { type: "string", enum: ["always", "start"], description: "Title visibility duration: always (full clip) or start (intro only)." },
        title_background: { type: "string", enum: ["none", "dark", "accent"], description: "Edge-to-edge horizontal banner behind the title: none, dark, or accent." },
        show_credits: { type: "boolean", description: "Display subtle attribution credits in the bottom footer of the video." },
        credits_text: { type: "string", description: "Custom credits text (optional; defaults to video author)." },
        wait_seconds: { type: "number", description: "Optional (0 to 60s): if > 0, waits inline until completion or timeout (default: 0)." },
      },
      required: ["url"],
      additionalProperties: false,
    },
    execution: { taskSupport: "optional" },
  },
  {
    name: "delete_video",
    description: "Deletes a video/draft along with all of its clips, renders, and server files.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
  },
  {
    name: "save_ai_clips",
    description:
      "Saves clips selected via MCP to a video/draft and sets project status to 'ready'. Validates timestamps within 0..duration and returns 'warnings' if any clip falls outside min_len/max_len. NOTE: by default REPLACES all existing clips on the video; pass append=true to keep existing clips. Use sort='chronological' to return clips in timeline order.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "Video/draft ID." },
        append: {
          type: "boolean",
          description: "If true, appends to existing clips instead of replacing them (default: false).",
        },
        sort: {
          type: "string",
          enum: ["score", "chronological"],
          description: "Order of returned clips: 'score' (default) or 'chronological'.",
        },
        clips: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              start: { type: "number", description: "Start time in seconds." },
              end: { type: "number", description: "End time in seconds." },
              title: { type: "string", description: "Short clip title." },
              description: { type: "string", description: "Post caption/description." },
              hashtags: { type: "array", items: { type: "string" } },
              score: { type: "number", description: "Score from 1 to 10." },
              reason: { type: "string", description: "Editorial rationale." },
            },
            required: ["start", "end", "title"],
            additionalProperties: false,
          },
        },
      },
      required: ["video_id", "clips"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "generate_clips_with_ai",
    description:
      "Runs automatic clip selection from the existing transcript using the server-configured AI provider or falling back to the local heuristic engine. Replaces existing clips. Optionally queues renders for all clips if auto_render_on_ai=true and AI succeeds.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "Video or draft ID." },
        focus: { type: "string", enum: ["viral", "humor", "podcast", "dicas", "polemicas", "custom"] },
        custom_prompt: { type: "string" },
        trim_start: { type: "number", minimum: 0, description: "Optional start timestamp in seconds to restrict clip selection." },
        trim_end: { type: "number", exclusiveMinimum: 0, description: "Optional end timestamp in seconds (must be > trim_start)." },
        min_len: { type: "number", description: "Minimum clip duration in seconds (5 to 600)." },
        max_len: { type: "number", description: "Maximum clip duration in seconds (5 to 600)." },
        max_clips: { type: "number", description: "Maximum number of clips (integer 1 to 20)." },
        caption_language: { type: "string", description: "Desired subtitle language tag. If translation is pending, inspect get_video_config_and_transcript and call save_caption_translation before rendering." },
        auto_render_on_ai: { type: "boolean", description: "If true, automatically queues 9:16 renders for selected clips when AI selection succeeds." },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
    execution: { taskSupport: "optional" },
  },
  {
    name: "transcribe_video",
    description:
      "Re-transcribes an imported video. Set force_whisper=true to use local faster-whisper with word-level timestamps instead of online or embedded captions. Runs in background returning job_id — track via wait_for_job, wait_for_video, or get_job_status.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "Video or draft ID." },
        force_whisper: { type: "boolean", description: "If true, bypass captions and run local Whisper. If omitted, uses the video's saved setting." },
        language: {
          type: "string",
          description: "Audio language: 'auto' (default, auto-detect) or a language code such as en, pt, es.",
        },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
    execution: { taskSupport: "optional" },
  },
  {
    name: "skip_transcription",
    description:
      "Immediately cancels an in-progress Whisper transcription or marks the video to skip transcription (for speech-free videos) so workflow can proceed.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "Queued or processing video ID." },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
  },
  {
    name: "save_caption_translation",
    description: "Save translated subtitles in the requested language. Pass one text per source segment in order and the revision from get_video_config_and_transcript.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
        revision: { type: "string" },
        texts: { type: "array", items: { type: "string" } },
      },
      required: ["video_id", "revision", "texts"],
      additionalProperties: false,
    },
  },
  {
    name: "update_transcript",
    description:
      "Fixes misheard Whisper words (e.g., 'Keek' -> 'Heat') while preserving exact word-level timestamps for burned-in captions, or replaces the full transcript text.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "Video ID." },
        replacements: {
          type: "array",
          description: "List of case-insensitive find/replace rules preserving exact Whisper timestamps.",
          items: {
            type: "object",
            properties: {
              find: { type: "string", description: "Incorrect word or phrase (e.g., 'Keek', 'his assist')." },
              replace: { type: "string", description: "Corrected word or phrase (e.g., 'Heat', 'physicists')." },
            },
            required: ["find", "replace"],
            additionalProperties: false,
          },
        },
        text: {
          type: "string",
          description: "Full replacement transcript text (optional; used only when 'replacements' is omitted).",
        },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_clips",
    description: "Lists clips for a video, sorted by score or chronologically.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
        sort: {
          type: "string",
          enum: ["score", "chronological"],
          description: "Sort order: 'score' (default) or 'chronological'.",
        },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "update_clip",
    description: "Updates start/end timestamps, title, description, hashtags, and per-clip render/caption/title/credits settings.",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string" },
        start: { type: "number" },
        end: { type: "number" },
        title: { type: "string" },
        description: { type: "string" },
        hashtags: { type: "string" },
        mode: { type: "string", enum: ["fill", "blur"] },
        smart_framing: { type: "string", enum: ["default", "off", "auto"], description: "Optional automatic face framing override: 'auto', 'off', or 'default' (clears per-clip override to inherit the parent video's setting)." },
        face_min_height: { type: "number", exclusiveMinimum: 0, maximum: 1, description: "Minimum face height as a fraction of the frame. Default 0.1." },
        min_segment: { type: "number", exclusiveMinimum: 0, description: "Minimum automatic layout segment duration in seconds. Default 2." },
        crop_x: { type: "number", minimum: 0, maximum: 1, description: "Horizontal crop alignment from 0.0 (left) to 1.0 (right)." },
        captions: { type: "boolean" },
        caption_style: { type: "string", enum: ["yellow", "white", "violet"] },
        caption_position: { type: "string", enum: ["auto", "bottom", "center"] },
        caption_size: { type: "string", enum: ["sm", "md", "lg", "xl"] },
        uppercase: { type: "boolean" },
        show_title: { type: "boolean" },
        title_position: { type: "string", enum: ["top", "center", "bottom"] },
        title_duration: { type: "string", enum: ["always", "start"] },
        title_background: { type: "string", enum: ["none", "dark", "accent"] },
        show_credits: { type: "boolean" },
        credits_text: { type: "string" },
      },
      required: ["clip_id"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_clip",
    description: "Deletes a single clip and its renders without deleting the parent video or other clips.",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string", description: "ID of the clip to delete." },
      },
      required: ["clip_id"],
      additionalProperties: false,
    },
  },
  {
    name: "render_clip",
    description:
      "Renders a clip as a 9:16 vertical MP4 (1080x1920) with FFmpeg-burned captions, title, and credits. Pass wait_seconds (e.g. 45) to wait inline and receive public_url immediately on completion, or monitor via wait_for_job / get_job_status / MCP Tasks.",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string" },
        mode: { type: "string", enum: ["fill", "blur"] },
        smart_framing: { type: "string", enum: ["off", "auto"], description: "Overrides the clip/video framing setting for this render. Explicit mode or crop_x takes precedence." },
        face_min_height: { type: "number", exclusiveMinimum: 0, maximum: 1, description: "Minimum face height as a fraction of the frame. Default 0.1." },
        min_segment: { type: "number", exclusiveMinimum: 0, description: "Minimum automatic layout segment duration in seconds. Default 2." },
        crop_x: { type: "number", minimum: 0, maximum: 1, description: "Horizontal crop alignment from 0.0 (left) to 1.0 (right)." },
        captions: { type: "boolean" },
        caption_style: { type: "string", enum: ["yellow", "white", "violet"] },
        caption_position: { type: "string", enum: ["auto", "bottom", "center"] },
        caption_size: { type: "string", enum: ["sm", "md", "lg", "xl"], description: "Caption size: sm, md, lg, or xl." },
        uppercase: { type: "boolean" },
        show_title: { type: "boolean", description: "Burn the clip title onto the video." },
        title_position: { type: "string", enum: ["top", "center", "bottom"], description: "Title vertical placement: top, center, or bottom." },
        title_duration: { type: "string", enum: ["always", "start"], description: "Title duration: always (entire clip) or start (opening only)." },
        title_background: { type: "string", enum: ["none", "dark", "accent"], description: "Edge-to-edge horizontal title background bar: none, dark, or accent." },
        show_credits: { type: "boolean", description: "Display subtle credits in the bottom footer." },
        credits_text: { type: "string", description: "Custom credits text (optional; defaults to video author)." },
        wait_seconds: { type: "number", description: "Optional (0 to 60s): waits inline for render completion and returns the final result (default: 0)." },
      },
      required: ["clip_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
    execution: { taskSupport: "optional" },
  },
  {
    name: "render_all_clips",
    description:
      "Queues 9:16 vertical MP4 renders for all clips of a video (matching the UI 'Render all' action). Uses each clip's saved visual/framing settings by default, or applies optional overrides across all clips. Monitor queued renders with list_renders, get_job_status, or wait_for_job.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "Video ID whose clips should be rendered." },
        only_unrendered: { type: "boolean", description: "If true, skips clips that already have a queued, processing, or completed render (default: false)." },
        mode: { type: "string", enum: ["fill", "blur"] },
        smart_framing: { type: "string", enum: ["off", "auto"], description: "Overrides framing for all queued renders." },
        face_min_height: { type: "number", exclusiveMinimum: 0, maximum: 1 },
        min_segment: { type: "number", exclusiveMinimum: 0 },
        crop_x: { type: "number", minimum: 0, maximum: 1 },
        captions: { type: "boolean" },
        caption_style: { type: "string", enum: ["yellow", "white", "violet"] },
        caption_position: { type: "string", enum: ["auto", "bottom", "center"] },
        caption_size: { type: "string", enum: ["sm", "md", "lg", "xl"] },
        uppercase: { type: "boolean" },
        show_title: { type: "boolean" },
        title_position: { type: "string", enum: ["top", "center", "bottom"] },
        title_duration: { type: "string", enum: ["always", "start"] },
        title_background: { type: "string", enum: ["none", "dark", "accent"] },
        show_credits: { type: "boolean" },
        credits_text: { type: "string" },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "get_job_status",
    description:
      "Returns the status, progress (0 to 100), and estimated_remaining_seconds for any job_id (returned by add_video_url, transcribe_video, or render_clip).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID returned by add_video_url, transcribe_video, or render_clip." },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "cancel_job",
    description:
      "Cancels a queued or active video processing job (download/transcription) or render job. Pass job_id, video_id, or render_id.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID returned by add_video_url, transcribe_video, or render_clip." },
        video_id: { type: "string", description: "Video ID to cancel from the queue." },
        render_id: { type: "string", description: "Render ID to cancel from the queue." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wait_for_video",
    description:
      "Efficient server-side long-poll (no sleep needed): waits until the video changes state or finishes (ready/draft/failed), or until timeout_seconds (1 to 60s, default 45s). Returns status, progress (0-100), and estimated_remaining_seconds.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "Processing video ID." },
        timeout_seconds: { type: "number", description: "Maximum wait time for this call in seconds (1 to 60s, default 45s)." },
        wait_until: {
          type: "string",
          enum: ["terminal", "stage_change"],
          description: "'terminal' (default: wait for ready/draft/failed) or 'stage_change' (return as soon as status advances).",
        },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "wait_for_job",
    description:
      "Efficient server-side long-poll (no sleep needed) for any job_id (especially render_clip or transcribe_video): waits until done/failed or timeout_seconds (1 to 60s, default 45s). Includes progress (0-100), ETA, and public_url when ready.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID." },
        timeout_seconds: { type: "number", description: "Maximum wait time for this call in seconds (1 to 60s, default 45s)." },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "get_render_status",
    description:
      "Returns the status, progress (0 to 100), estimated remaining time, and metadata for an MP4 render. Includes a signed public_url when completed on HTTPS.",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string" },
      },
      required: ["render_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "list_renders",
    description: "Lists rendered MP4 files in Exports (optionally filtered by video_id, clip_id, or scope).",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
        clip_id: { type: "string" },
        scope: {
          type: "string",
          enum: ["all", "used"],
          description: "Filter to 'all' renders (default) or 'used' (completed renders that were downloaded, scheduled, or published).",
        },
      },
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "delete_render",
    description: "Deletes a rendered video (MP4 file and Exports record).",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string" },
      },
      required: ["render_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_accounts",
    description: "Lists connected social accounts and webhooks.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "sync_account",
    description: "Refreshes connected channels for a multi-channel publishing account (such as Postiz or Schedule & Chill).",
    inputSchema: {
      type: "object",
      properties: {
        account_id: { type: "string", description: "Connected account ID from list_accounts." },
      },
      required: ["account_id"],
      additionalProperties: false,
    },
  },
  {
    name: "schedule_post",
    description:
      "Publishes immediately or schedules a rendered clip to one or more connected accounts. Schedule & Chill TikTok posts use public visibility automatically. Future scheduled posts stay in Cutso's Schedule queue (status 'scheduled', result null) and are sent to the provider only at the scheduled time.",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string" },
        account_id: { type: "string", description: "Target account ID (required unless 'targets' is provided)." },
        title: { type: "string" },
        description: { type: "string" },
        scheduled_at: {
          type: "number",
          description: "Unix timestamp in seconds (optional; omit to publish now. If in the future, Cutso queues it until the scheduled time).",
        },
        channel_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional for providers with synced channels: target channel IDs (omit to use all channels).",
        },
        targets: {
          type: "array",
          minItems: 1,
          description: "Optional batch targets to schedule/publish across multiple accounts in one call (overrides account_id/channel_ids).",
          items: {
            type: "object",
            properties: {
              account_id: { type: "string" },
              channel_ids: { type: "array", items: { type: "string" } },
            },
            required: ["account_id"],
            additionalProperties: false,
          },
        },
      },
      required: ["render_id", "title"],
      additionalProperties: false,
    },
  },
  {
    name: "list_posts",
    description: "Lists scheduled, published, failed, or cancelled posts (optionally filtered by status).",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["scheduled", "publishing", "published", "failed", "cancelled"] },
      },
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "update_post",
    description:
      "Updates one or more queued posts (status 'scheduled') in place without cancelling or re-scheduling: change title, description, scheduled_at, render_id, account_id, or channel_ids (e.g. removing YouTube while keeping Facebook/Instagram). Omitted fields keep their existing values. Only posts still in Cutso's queue ('scheduled', not yet sent to the external provider) can be updated.",
    inputSchema: {
      type: "object",
      properties: {
        post_id: {
          type: "string",
          description: "Scheduled post ID to update (required unless 'post_ids' is provided).",
        },
        post_ids: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description:
            "Optional list of scheduled post IDs to update atomically with the same changes while preserving each post's untouched fields.",
        },
        render_id: { type: "string", description: "Optional replacement completed render ID." },
        account_id: { type: "string", description: "Optional replacement connected account ID." },
        channel_ids: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description:
            "Optional replacement channel IDs for multi-channel providers (e.g. keep only Facebook & Instagram channels). At least one channel must be selected.",
        },
        title: { type: "string", description: "Optional updated post title." },
        description: { type: "string", description: "Optional updated post caption/description." },
        scheduled_at: {
          type: ["number", "null"],
          description:
            "Optional updated Unix timestamp in seconds (or null to publish immediately). Omit to keep the current scheduled time.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "delete_post",
    description:
      "Manages post deletion in Schedule: on 'scheduled' posts, omitting remove=true cancels the post (status becomes 'cancelled' keeping history); pass remove=true (or call on failed/cancelled posts) to delete permanently.",
    inputSchema: {
      type: "object",
      properties: {
        post_id: { type: "string" },
        remove: {
          type: "boolean",
          description: "If true, permanently deletes even if status was 'scheduled' (default: false — cancels scheduled posts and removes failed/cancelled ones).",
        },
      },
      required: ["post_id"],
      additionalProperties: false,
    },
  },
];

async function executeMcpTool(
  uid: number,
  name: string,
  args: Record<string, unknown>,
  reqOrigin?: string,
  onProgressTick?: (progress: number, message: string) => void
): Promise<Record<string, unknown>> {
  const requireOwnedVideo = (vid: string) => {
    const v = db.videos.get(vid);
    if (!v || v.user_id !== uid) throw new Error("video not found");
    return v;
  };
  const requireOwnedClip = (cid: string) => {
    const c = findOwnedClip(cid, uid);
    if (!c) throw new Error("clip not found");
    return c;
  };

  switch (name) {
    case "list_drafts": {
      // Include drafts still processing so they remain visible right after add_video_url.
      const admin = auth.isAdmin(uid);
      const pending = ["queued", "downloading", "transcribing"];
      const drafts = db.videos.where("user_id", uid)
        .filter(
          (v) =>
            (v.status === "draft" || (v.options?.save_as_draft === true && pending.includes(v.status)))
        )
        .sort((a, b) => b.created_at - a.created_at)
        .map((v) => {
          const tr = db.transcripts.get(v.id);
          const p = services.getVideoProgressInfo(v, admin);
          const rawSrc = tr?.source ?? "none";
          return {
            video_id: v.id,
            title: v.title,
            author: v.author,
            duration: v.duration,
            status: v.status,
            ...p,
            ready_for_clips: v.status === "draft",
            has_real_media: v.has_real_media,
            has_transcript: (tr?.segments.length ?? 0) > 0,
            transcript_source: !admin && rawSrc === "whisper" ? "automatic" : rawSrc,
            warning: admin ? (v.warning ?? null) : services.sanitizeWarningForUser(v.warning),
            options: v.options,
            created_at: v.created_at,
          };
        });
      const aiInfo = getUserAiPublicInfo(uid);
      return {
        count: drafts.length,
        gemini_api_configured: aiInfo.configured,
        ai_configured: aiInfo.configured,
        ai_engine: aiInfo.engine_label || null,
        drafts,
      };
    }

    case "list_videos": {
      const admin = auth.isAdmin(uid);
      const statusFilter = typeof args.status === "string" ? args.status : null;
      const includeFailed = args.include_failed === true || statusFilter === "failed";
      const allUserVideos = db.videos.where("user_id", uid);
      const hiddenFailedCount =
        !statusFilter && !includeFailed
          ? allUserVideos.filter((v) => v.status === "failed").length
          : 0;
      const items = allUserVideos
        .filter((v) => {
          if (statusFilter) return v.status === statusFilter;
          return includeFailed || v.status !== "failed";
        })
        .sort((a, b) => b.created_at - a.created_at)
        .map((v) => {
          const p = services.getVideoProgressInfo(v, admin);
          return {
            video_id: v.id,
            title: v.title,
            author: v.author,
            duration: v.duration,
            status: v.status,
            ...p,
            analysis_engine: services.resolveAnalysisEngine(v),
            ai_label: v.ai_label ?? null,
            clips_count: services.listClips(v.id).length,
            error: admin ? v.error : services.sanitizeErrorForUser(v.error),
            error_detail: admin ? (v.error_detail ?? null) : null,
            warning: admin ? (v.warning ?? null) : services.sanitizeWarningForUser(v.warning),
            options: v.options,
            created_at: v.created_at,
          };
        });
      return {
        videos: items,
        ...(hiddenFailedCount > 0 ? { hidden_failed_count: hiddenFailedCount } : {}),
      };
    }

    case "get_video_config_and_transcript": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const admin = auth.isAdmin(uid);
      const sort = args.sort === "chronological" ? "chronological" : "score";
      const tr = db.transcripts.get(v.id) || {
        language: "und",
        duration: v.duration || 0,
        source: "none",
        segments: [],
      };
      const p = services.getVideoProgressInfo(v, admin);
      const rawSrc = tr.source || "none";
      const existingClips = services.listClips(v.id, sort);
      const hasRenders = existingClips.some((c) => db.renders.where("clip_id", c.id).length > 0);
      return {
        video_id: v.id,
        title: v.title,
        author: v.author,
        source_url: v.source_url,
        duration: v.duration,
        resolution: v.resolution,
        status: v.status,
        ...p,
        ...services.videoLanguageInfo(v, admin),
        analysis_engine: services.resolveAnalysisEngine(v),
        ai_label: v.ai_label ?? null,
        has_real_media: v.has_real_media,
        has_renders: hasRenders,
        error: admin ? v.error : services.sanitizeErrorForUser(v.error),
        error_detail: admin ? (v.error_detail ?? null) : null,
        warning: admin ? (v.warning ?? null) : services.sanitizeWarningForUser(v.warning),
        options: { smart_framing: "off", caption_position: "auto", ...v.options },
        smart_framing: v.options.smart_framing ?? "off",
        gemini_api_configured: isAiConfigured(uid),
        ai_configured: isAiConfigured(uid),
        caption_translation: v.options.caption_language && tr.segments.length && !matchesCaptionLanguage(tr.language, v.options.caption_language)
          ? { target: v.options.caption_language, revision: transcriptRevision(tr), next_tool: "save_caption_translation" } : null,
        transcript: {
          language: tr.language,
          source: !admin && rawSrc === "whisper" ? "automatic" : rawSrc,
          caption_format: tr.caption_format,
          segments_count: tr.segments.length,
          segments: tr.segments.map((s) => ({
            start: s.start,
            end: s.end,
            text: s.text,
          })),
        },
        existing_clips: existingClips,
      };
    }

    case "add_video_url": {
      const url = String(args.url || "").trim();
      services.assertValidVideoCandidateUrl(url);
      const admin = auth.isAdmin(uid);
      const opts = services.validateAndSanitizeAnalysisOptions(args, {
        save_as_draft: true,
        skip_transcription: false,
        auto_render_on_ai: false,
        focus: "viral",
        custom_prompt: "",
        min_len: 30,
        max_len: 90,
        max_clips: 8,
        smart_framing: "off",
        mode: "fill",
        captions: true,
        caption_style: "yellow",
        caption_position: "auto",
        caption_size: "md",
        uppercase: true,
        show_title: false,
        title_position: "top",
        title_duration: "always",
        title_background: "none",
        show_credits: false,
        credits_text: "",
      });
      opts.caption_translation_mcp = true;
      const selectionMode = opts.save_as_draft ? "manual" : "ai";
      let existing = services.findDownloadedVideo(url, uid, opts.caption_language, opts.force_whisper);
      const meta = existing ? undefined : await services.probeUrlMetadata(url, uid);
      existing ??= services.findDownloadedVideo(url, uid, opts.caption_language, opts.force_whisper);
      if (existing) {
        const { job_id: progressJobId, ...progressRest } = services.getVideoProgressInfo(existing, admin);
        return {
          video_id: existing.id,
          job_id: services.findLatestVideoJob(existing.id)?.id ?? progressJobId ?? null,
          reused: true,
          ...services.videoLanguageInfo(existing, admin),
          status: existing.status,
          ...progressRest,
        };
      }
      const added = services.addVideoUrl(url, uid, opts, meta);
      const waitSeconds =
        typeof args.wait_seconds === "number" && args.wait_seconds > 0
          ? Math.min(60, args.wait_seconds)
          : 0;
      if (waitSeconds > 0) {
        const waited = await services.waitForJob(added.job_id, uid, {
          timeout_seconds: waitSeconds,
          reqOrigin,
          onProgressTick: onProgressTick
            ? (snap) => onProgressTick(Number(snap.progress ?? 0), String(snap.message || "processing"))
            : undefined,
        });
        return {
          ...added,
          selection: selectionMode,
          save_as_draft: opts.save_as_draft,
          auto_render_on_ai: Boolean(opts.auto_render_on_ai),
          metadata: meta,
          ...waited,
          ...services.videoLanguageInfo(requireOwnedVideo(added.video_id), admin),
        };
      }
      const snap = services.getJobSnapshot(added.job_id, uid, reqOrigin);
      return {
        ...added,
        selection: selectionMode,
        save_as_draft: opts.save_as_draft,
        auto_render_on_ai: Boolean(opts.auto_render_on_ai),
        metadata: meta,
        ...services.videoLanguageInfo(requireOwnedVideo(added.video_id), admin),
        status: "queued",
        progress: snap.progress,
        message: snap.message,
        queue_position: snap.queue_position,
        queue_total: snap.queue_total,
        queue_stage: snap.queue_stage,
        estimated_remaining_seconds: snap.estimated_remaining_seconds,
      };
    }

    case "delete_video": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      services.deleteVideoProject(v.id);
      return { ok: true, video_id: v.id };
    }

    case "save_ai_clips": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const clips = Array.isArray(args.clips) ? args.clips : [];
      const sort = args.sort === "chronological" ? "chronological" : "score";
      const saved = services.saveManualClips(
        v.id,
        clips as Array<{
          start: number;
          end: number;
          title: string;
          description?: string;
          hashtags?: string[] | string;
          score?: number;
          reason?: string;
        }>,
        "mcp",
        { append: args.append === true, sort }
      );
      const warnings = services.getClipDurationWarnings(saved, v);
      return {
        ok: true,
        video_id: v.id,
        status: "ready",
        analysis_engine: "mcp",
        sort,
        clips_count: saved.length,
        warnings,
        clips: saved,
      };
    }

    case "generate_clips_with_ai": {
      services.assertAcceptingNewJobs();
      const v = requireOwnedVideo(String(args.video_id || ""));
      const override: AnalysisOptions = {};
      if (typeof args.focus === "string") override.focus = args.focus;
      if (typeof args.custom_prompt === "string") override.custom_prompt = args.custom_prompt;
      if (typeof args.trim_start === "number") override.trim_start = args.trim_start;
      if (typeof args.trim_end === "number") override.trim_end = args.trim_end;
      if (typeof args.min_len === "number") override.min_len = args.min_len;
      if (typeof args.max_len === "number") override.max_len = args.max_len;
      if (typeof args.max_clips === "number") override.max_clips = args.max_clips;
      if (typeof args.caption_language === "string") override.caption_language = args.caption_language;
      if (typeof args.auto_render_on_ai === "boolean") override.auto_render_on_ai = args.auto_render_on_ai;
      const result = await services.generateClipsForVideo(v.id, override);
      const admin = auth.isAdmin(uid);
      const refreshed = db.videos.get(v.id) || v;
      const tr = db.transcripts.get(v.id);
      const pendingTranslation =
        refreshed.options.caption_language &&
        tr &&
        tr.segments.length > 0 &&
        !matchesCaptionLanguage(tr.language, refreshed.options.caption_language)
          ? {
              target: refreshed.options.caption_language,
              revision: transcriptRevision(tr),
              next_tool: "save_caption_translation",
            }
          : null;
      const autoRenderRequested = args.auto_render_on_ai === true;
      const queuedRenders: Array<Record<string, unknown>> = [];
      if (autoRenderRequested && (result.engine === "ai" || result.engine === "gemini") && result.clips.length > 0) {
        const renderOpts: Record<string, unknown> = {
          smart_framing: refreshed.options.smart_framing,
          ...(refreshed.options.smart_framing !== "auto" ? { mode: refreshed.options.mode ?? "fill" } : {}),
          captions: refreshed.options.captions,
          caption_style: refreshed.options.caption_style,
          caption_position: refreshed.options.caption_position,
          caption_size: refreshed.options.caption_size,
          uppercase: refreshed.options.uppercase,
          show_title: refreshed.options.show_title,
          title_position: refreshed.options.title_position,
          title_duration: refreshed.options.title_duration,
          title_background: refreshed.options.title_background,
          show_credits: refreshed.options.show_credits,
          credits_text: refreshed.options.credits_text,
        };
        for (const clip of result.clips) {
          try {
            const started = services.startRender(clip.id, uid, renderOpts);
            const r = db.renders.get(started.render_id);
            const rp = r ? services.getRenderProgressInfo(r, admin) : null;
            queuedRenders.push({
              clip_id: clip.id,
              clip_title: clip.title,
              ...started,
              status: r?.status ?? "queued",
              ...(rp ? { queue_position: rp.queue_position, queue_total: rp.queue_total, queue_stage: rp.queue_stage } : {}),
            });
          } catch {
            // skip clip if media unavailable or cannot render
          }
        }
      }
      return {
        ok: true,
        video_id: v.id,
        engine: result.engine,
        analysis_engine: result.engine,
        ai_error: services.getAiGenerationError(result.ai_error, admin),
        warning: admin ? result.warning : services.sanitizeWarningForUser(result.warning),
        gemini_api_configured: isAiConfigured(uid),
        ai_configured: isAiConfigured(uid),
        caption_translation: pendingTranslation,
        clips_count: result.clips.length,
        clips: result.clips,
        ...(autoRenderRequested ? { auto_rendered_count: queuedRenders.length, renders: queuedRenders } : {}),
      };
    }

    case "transcribe_video": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const started = services.startTranscription(v.id, uid, {
        language: typeof args.language === "string" ? args.language : undefined,
        force_whisper: typeof args.force_whisper === "boolean" ? args.force_whisper : undefined,
      });
      return { ok: true, video_id: v.id, job_id: started.job_id, status: "transcribing" };
    }

    case "skip_transcription": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const res = services.skipTranscription(v.id, uid);
      return { ok: true, video_id: v.id, ...res };
    }

    case "save_caption_translation": {
      const video = requireOwnedVideo(String(args.video_id || ""));
      const source = db.transcripts.get(video.id);
      const target = video.options.caption_language;
      if (!source || !target || transcriptRevision(source) !== args.revision) throw new Error("Read the current transcript and target language first");
      const translated = translatedTranscript(source, target, args.texts);
      transaction(() => {
        db.transcripts.set(video.id, translated);
        video.warning = video.warning?.split(" · ").filter(w => w !== pendingCaptionWarning).join(" · ") || null;
        db.videos.update(video);
      });
      return { video_id: video.id, language: target, segments_count: translated.segments.length };
    }
    case "update_transcript": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const replacements = Array.isArray(args.replacements)
        ? (args.replacements as Array<{ find: string; replace: string }>)
        : null;
      if (replacements && replacements.length > 0) {
        const existing = db.transcripts.get(v.id);
        if (!existing || existing.segments.length === 0) {
          throw new Error("video does not have a transcript yet for find-and-replace");
        }
        const patched = services.patchTranscriptSegments(existing, replacements);
        db.transcripts.set(v.id, patched.transcript);
        return {
          ok: true,
          video_id: v.id,
          source: patched.transcript.source || "manual",
          replacements_applied: patched.replacements_applied,
          segments_count: patched.transcript.segments.length,
        };
      }
      if (typeof args.text === "string") {
        const tr = services.buildTranscriptFromPlainText(args.text, v.duration || 120);
        db.transcripts.set(v.id, tr);
        return {
          ok: true,
          video_id: v.id,
          source: tr.source || "manual",
          replacements_applied: 0,
          segments_count: tr.segments.length,
        };
      }
      throw new Error("provide 'replacements' or 'text' to update the transcript");
    }

    case "list_clips": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const sort = args.sort === "chronological" ? "chronological" : "score";
      return { video_id: v.id, sort, clips: services.listClips(v.id, sort) };
    }

    case "update_clip": {
      const c = requireOwnedClip(String(args.clip_id || ""));
      const normalizedArgs: Record<string, unknown> = { ...args };
      if (normalizedArgs.smart_framing === "default") {
        normalizedArgs.smart_framing = null;
      }
      const updated = services.updateClip(c, normalizedArgs);
      const ownerVideo = db.videos.get(updated.video_id);
      const warnings = ownerVideo ? services.getClipDurationWarnings([updated], ownerVideo) : [];
      return { ...updated, warnings };
    }

    case "delete_clip": {
      const c = requireOwnedClip(String(args.clip_id || ""));
      services.deleteClip(c.id);
      return { ok: true, clip_id: c.id, video_id: c.video_id };
    }

    case "render_clip": {
      const c = requireOwnedClip(String(args.clip_id || ""));
      const started = services.startRender(c.id, uid, {
        mode: args.mode,
        crop_x: args.crop_x,
        smart_framing: args.smart_framing,
        face_min_height: args.face_min_height,
        min_segment: args.min_segment,
        captions: args.captions,
        caption_style: args.caption_style,
        caption_position: args.caption_position,
        caption_size: args.caption_size,
        uppercase: args.uppercase,
        show_title: args.show_title,
        title_position: args.title_position,
        title_duration: args.title_duration,
        title_background: args.title_background,
        show_credits: args.show_credits,
        credits_text: args.credits_text,
      });
      const waitSeconds =
        typeof args.wait_seconds === "number" && args.wait_seconds > 0
          ? Math.min(60, args.wait_seconds)
          : 0;
      if (waitSeconds > 0) {
        const waited = await services.waitForJob(started.job_id, uid, {
          timeout_seconds: waitSeconds,
          reqOrigin,
          onProgressTick: onProgressTick
            ? (snap) => onProgressTick(Number(snap.progress ?? 0), String(snap.message || "rendering"))
            : undefined,
        });
        const renderObj = (waited.render && typeof waited.render === "object"
          ? waited.render
          : {}) as Record<string, unknown>;
        return {
          ...started,
          ...renderObj,
          id: started.render_id,
          job_status: waited.status,
          completed: waited.completed,
          timed_out: waited.timed_out,
          progress: waited.progress,
          message: waited.message,
          elapsed_seconds: waited.elapsed_seconds,
          estimated_remaining_seconds: waited.estimated_remaining_seconds,
        };
      }
      const snap = services.getJobSnapshot(started.job_id, uid, reqOrigin);
      return {
        ...started,
        status: snap.status,
        progress: snap.progress,
        message: snap.message,
        queue_position: snap.queue_position,
        queue_total: snap.queue_total,
        queue_stage: snap.queue_stage,
        estimated_remaining_seconds: snap.estimated_remaining_seconds,
      };
    }

    case "render_all_clips": {
      services.assertAcceptingNewJobs();
      const v = requireOwnedVideo(String(args.video_id || ""));
      const admin = auth.isAdmin(uid);
      const clips = services.listClips(v.id, "chronological");
      if (clips.length === 0) {
        throw new Error("no clips found for this video");
      }
      const onlyUnrendered = args.only_unrendered === true;
      const overrideKeys = [
        "mode",
        "crop_x",
        "smart_framing",
        "face_min_height",
        "min_segment",
        "captions",
        "caption_style",
        "caption_position",
        "caption_size",
        "uppercase",
        "show_title",
        "title_position",
        "title_duration",
        "title_background",
        "show_credits",
        "credits_text",
      ] as const;
      const sharedOverrides: Record<string, unknown> = {};
      for (const k of overrideKeys) {
        if (args[k] !== undefined) sharedOverrides[k] = args[k];
      }

      const renders: Array<Record<string, unknown>> = [];
      const errors: Array<{ clip_id: string; clip_title: string; error: string }> = [];
      let skippedCount = 0;

      for (const clip of clips) {
        if (onlyUnrendered) {
          const latest = [...db.renders.values()]
            .filter((r) => r.clip_id === clip.id)
            .sort((a, b) => b.created_at - a.created_at)[0];
          if (latest && (latest.status === "queued" || latest.status === "processing" || latest.status === "completed")) {
            skippedCount++;
            continue;
          }
        }
        try {
          const started = services.startRender(clip.id, uid, sharedOverrides);
          const r = db.renders.get(started.render_id);
          const rp = r ? services.getRenderProgressInfo(r, admin) : null;
          renders.push({
            id: started.render_id,
            ...started,
            clip_id: clip.id,
            clip_title: clip.title,
            status: r?.status ?? "queued",
            progress: rp?.progress ?? 10,
            message: rp?.message ?? "queued for render",
            queue_position: rp?.queue_position ?? null,
            queue_total: rp?.queue_total ?? 0,
            queue_stage: rp?.queue_stage ?? "render",
            estimated_remaining_seconds: rp?.estimated_remaining_seconds ?? null,
          });
        } catch (err) {
          errors.push({
            clip_id: clip.id,
            clip_title: clip.title,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return {
        ok: true,
        video_id: v.id,
        total_clips: clips.length,
        queued_count: renders.length,
        skipped_count: skippedCount,
        renders,
        ...(errors.length > 0 ? { errors } : {}),
      };
    }

    case "get_job_status": {
      const jid = String(args.job_id || "");
      return services.getJobSnapshot(jid, uid, reqOrigin);
    }

    case "cancel_job": {
      const admin = auth.isAdmin(uid);
      const rawJobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
      const rawVideoId = typeof args.video_id === "string" ? args.video_id.trim() : "";
      const rawRenderId = typeof args.render_id === "string" ? args.render_id.trim() : "";

      let kind: "video" | "render";
      let entityId: string;
      let expectedJobId: string | undefined;

      if (rawJobId) {
        const j = db.jobs.get(rawJobId);
        if (!j || j.user_id !== uid) throw new Error("job not found");
        let payload: { video_id?: string; render_id?: string } = {};
        try {
          payload = JSON.parse(j.payload || "{}") as { video_id?: string; render_id?: string };
        } catch {
          // ignore
        }
        if (j.kind === "render" && payload.render_id) {
          kind = "render";
          entityId = payload.render_id;
        } else if (payload.video_id) {
          kind = "video";
          entityId = payload.video_id;
        } else {
          throw new Error("queue item is no longer cancellable");
        }
        expectedJobId = j.id;
      } else if (rawRenderId) {
        const r = findOwnedRender(rawRenderId, uid);
        if (!r) throw new Error("render not found");
        kind = "render";
        entityId = r.id;
      } else if (rawVideoId) {
        const v = requireOwnedVideo(rawVideoId);
        kind = "video";
        entityId = v.id;
      } else {
        throw new Error("provide job_id, video_id, or render_id");
      }

      if (!services.cancelQueueItem(kind, entityId, admin, expectedJobId)) {
        throw new Error("queue item is no longer cancellable");
      }
      return {
        ok: true,
        kind,
        id: entityId,
        ...(expectedJobId ? { job_id: expectedJobId } : {}),
        status: "cancelled",
      };
    }

    case "wait_for_video": {
      const vid = String(args.video_id || "");
      const timeoutSec = typeof args.timeout_seconds === "number" ? args.timeout_seconds : 45;
      const waitUntil = args.wait_until === "stage_change" ? "stage_change" : "terminal";
      return await services.waitForVideo(vid, uid, {
        timeout_seconds: timeoutSec,
        wait_until: waitUntil,
        onProgressTick: onProgressTick
          ? (snap) => onProgressTick(Number(snap.progress ?? 0), String(snap.message || snap.status || "waiting"))
          : undefined,
      });
    }

    case "wait_for_job": {
      const jid = String(args.job_id || "");
      const timeoutSec = typeof args.timeout_seconds === "number" ? args.timeout_seconds : 45;
      return await services.waitForJob(jid, uid, {
        timeout_seconds: timeoutSec,
        reqOrigin,
        onProgressTick: onProgressTick
          ? (snap) => onProgressTick(Number(snap.progress ?? 0), String(snap.message || snap.status || "waiting"))
          : undefined,
      });
    }

    case "get_render_status": {
      const rid = String(args.render_id || "");
      const r = findOwnedRender(rid, uid);
      if (!r) throw new Error("render not found");
      const clip = requireOwnedClip(r.clip_id);
      const admin = auth.isAdmin(uid);
      const p = services.getRenderProgressInfo(r, admin);
      return {
        id: r.id,
        clip_id: r.clip_id,
        clip_title: clip.title,
        status: r.status,
        ...p,
        duration: r.duration,
        size: r.size,
        error: admin ? r.error : services.sanitizeErrorForUser(r.error),
        warnings: services.getRenderWarnings(r, admin),
        file_url: r.status === "completed" ? `/api/renders/${r.id}/file` : null,
        public_url: r.status === "completed" ? auth.publicRenderUrl(r.id, reqOrigin) : null,
      };
    }

    case "list_renders": {
      const admin = auth.isAdmin(uid);
      const filterVid = typeof args.video_id === "string" ? args.video_id : null;
      const filterCid = typeof args.clip_id === "string" ? args.clip_id : null;
      const usedOnly = args.scope === "used";
      const postedRenderIds = usedOnly
        ? new Set(
            db.posts
              .where("user_id", uid)
              .filter((post) => post.status === "published" || post.status === "scheduled")
              .map((post) => post.render_id)
          )
        : new Set<string>();
      const renders = [...db.renders.values()]
        .map((r) => {
          if (usedOnly && (r.status !== "completed" || (!r.downloaded_at && !postedRenderIds.has(r.id)))) {
            return null;
          }
          const clip = db.clips.get(r.clip_id);
          const video = clip ? db.videos.get(clip.video_id) : undefined;
          if (!clip || !video || video.user_id !== uid) return null;
          if (filterVid && video.id !== filterVid) return null;
          if (filterCid && clip.id !== filterCid) return null;
          const p = services.getRenderProgressInfo(r, admin);
          return {
            id: r.id,
            clip_id: r.clip_id,
            clip_title: clip.title,
            video_id: video.id,
            video_title: video.title,
            status: r.status,
            ...p,
            duration: r.duration,
            size: r.size,
            error: admin ? r.error : services.sanitizeErrorForUser(r.error),
            warnings: services.getRenderWarnings(r, admin),
            public_url: r.status === "completed" ? auth.publicRenderUrl(r.id, reqOrigin) : null,
            created_at: r.created_at,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .sort((a, b) => b.created_at - a.created_at);
      return { renders };
    }

    case "delete_render": {
      const rid = String(args.render_id || "");
      const r = findOwnedRender(rid, uid);
      if (!r) throw new Error("render not found");
      services.deleteRender(r.id);
      return { ok: true, render_id: r.id };
    }

    case "list_accounts": {
      return {
        accounts: db.accounts.where("user_id", uid)
          .map(({ id, provider, network, label, channels, created_at }) => ({
            id,
            provider,
            network,
            label,
            channels: channels || [],
            created_at,
          })),
      };
    }

    case "sync_account": {
      const acc = db.accounts.get(String(args.account_id || ""));
      if (!acc || acc.user_id !== uid) throw new Error("account not found");
      const provider = getProvider(acc.provider);
      if (!provider?.syncChannels) {
        throw new Error("channel sync is unavailable for this provider");
      }
      const creds = parseAccountCredentials(acc.credentials);
      const channels = await provider.syncChannels(creds);
      acc.credentials = serializeAccountCredentials(creds);
      acc.channels = channels;
      acc.network = [...new Set(channels.map((c) => c.identifier))].join(", ");
      db.accounts.update(acc);
      return { ok: true, account_id: acc.id, channels };
    }

    case "schedule_post": {
      const r = findOwnedRender(String(args.render_id || ""), uid);
      if (!r) throw new Error("render not found");
      if (r.status !== "completed") throw new Error("render the clip before scheduling");
      if (args.scheduled_at !== undefined && args.scheduled_at !== null &&
          (typeof args.scheduled_at !== "number" || !Number.isFinite(args.scheduled_at))) {
        throw new Error("scheduled_at must be a Unix timestamp in seconds");
      }
      const hasTargets = args.targets !== undefined;
      const requested = hasTargets
        ? (args.targets as Array<{ account_id?: unknown; channel_ids?: unknown }>)
        : [{ account_id: args.account_id, channel_ids: args.channel_ids }];
      if (!Array.isArray(requested) || !requested.length) {
        throw new Error("Select at least one connected channel.");
      }
      const when = typeof args.scheduled_at === "number" ? args.scheduled_at : now();
      const postTitle = String(args.title || "").slice(0, 500);
      const postDescription = String(args.description || "").slice(0, 10000);
      const posts: Array<Parameters<typeof db.posts.set>[1]> = [];
      const seen = new Set<string>();
      for (const selection of requested) {
        const acc = db.accounts.get(String(selection?.account_id || ""));
        if (!acc || acc.user_id !== uid) throw new Error("account not found");
        const target = resolvePostChannels(acc, selection.channel_ids);
        if (
          !target ||
          seen.has(acc.id) ||
          (hasTargets && Array.isArray(selection.channel_ids) && !selection.channel_ids.length)
        ) {
          throw new Error("Select at least one connected channel.");
        }
        seen.add(acc.id);
        posts.push({
          id: newId(),
          user_id: uid,
          render_id: r.id,
          account_id: acc.id,
          provider: acc.provider,
          ...target,
          title: postTitle,
          description: postDescription,
          scheduled_at: when,
          status: "scheduled",
          result: null,
          error: null,
          created_at: now(),
        });
      }
      transaction(() => {
        for (const post of posts) db.posts.set(post.id, post);
      });
      return hasTargets
        ? { ids: posts.map((post) => post.id), scheduled_at: when, status: "scheduled" }
        : { id: posts[0].id, scheduled_at: when, status: "scheduled" };
    }

    case "list_posts": {
      const statusFilter = typeof args.status === "string" ? args.status : null;
      const posts = db.posts.where("user_id", uid)
        .filter((p) => !statusFilter || p.status === statusFilter)
        .sort((a, b) => b.scheduled_at - a.scheduled_at);
      return { posts };
    }

    case "update_post": {
      const hasBatch = args.post_ids !== undefined;
      if (hasBatch && (!Array.isArray(args.post_ids) || !args.post_ids.length)) {
        throw new Error("post_ids must be a non-empty array of post IDs");
      }
      const targetIds = hasBatch
        ? (args.post_ids as unknown[]).map((id) => String(id || ""))
        : [String(args.post_id || "")];
      const updated = updateScheduledPosts(uid, targetIds, {
        render_id: args.render_id,
        account_id: args.account_id,
        channel_ids: args.channel_ids,
        title: args.title,
        description: args.description,
        scheduled_at: args.scheduled_at,
      });
      return hasBatch
        ? { ok: true, updated_count: updated.length, posts: updated }
        : { ok: true, post: updated[0] };
    }

    case "delete_post": {
      const pid = String(args.post_id || "");
      const p = db.posts.get(pid);
      if (!p || p.user_id !== uid) throw new Error("post not found");
      if (p.status === "scheduled" && args.remove !== true) {
        p.status = "cancelled";
        db.posts.update(p);
        return { ok: true, post_id: p.id, status: "cancelled" };
      }
      db.posts.delete(p.id);
      return { ok: true, post_id: p.id, removed: true };
    }

    default:
      throw new Error("Unknown tool.");
  }
}

function setMcpCorsHeaders(req: Request, res: Response): void {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (!origin) return;
  try {
    const u = new URL(origin);
    const reqOrigin = auth.getRequestOrigin(req);
    const allowed =
      origin === reqOrigin ||
      u.hostname === "claude.ai" ||
      u.hostname.endsWith(".claude.ai") ||
      u.hostname === "chatgpt.com" ||
      u.hostname.endsWith(".chatgpt.com") ||
      u.hostname === "platform.openai.com" ||
      u.hostname.endsWith(".openai.com") ||
      u.hostname.endsWith(".oaistatic.com") ||
      u.hostname.endsWith(".oaiusercontent.com") ||
      u.hostname === "localhost" ||
      u.hostname === "127.0.0.1";
    if (allowed) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, X-MCP-Token"
      );
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    }
  } catch {
    // ignore invalid origin
  }
}

function buildMcpAppHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root {
    --bg: #0f0f14;
    --card: #16161e;
    --line: #272736;
    --fg: #f3f3f7;
    --mut: #9494a8;
    --acc: #2dd4bf;
    --ok: #34d399;
    --warn: #fbbf24;
    --bad: #f87171;
    color-scheme: dark;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 12px;
    font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    background: var(--bg);
    color: var(--fg);
    font-size: 13px;
    line-height: 1.45;
  }
  .hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--line);
  }
  .brand { font-weight: 700; font-size: 13.5px; color: var(--fg); }
  .sub { font-size: 12px; color: var(--mut); }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 10px;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 11px 12px;
  }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .title { font-weight: 600; font-size: 13.5px; color: var(--fg); margin: 0; }
  .meta { font-size: 12px; color: var(--mut); margin-top: 4px; }
  .badge {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 600;
    background: rgba(45, 212, 191, 0.14);
    color: var(--acc);
    border: 1px solid rgba(45, 212, 191, 0.25);
  }
  .ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.3); background: rgba(52, 211, 153, 0.1); }
  .warn { color: var(--warn); border-color: rgba(251, 191, 36, 0.3); background: rgba(251, 191, 36, 0.1); }
  .bad { color: var(--bad); border-color: rgba(248, 113, 113, 0.3); background: rgba(248, 113, 113, 0.1); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; }
  video {
    width: 100%;
    max-width: 280px;
    aspect-ratio: 9 / 16;
    background: #000;
    border-radius: 8px;
    margin-top: 8px;
    display: block;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-top: 8px;
    padding: 6px 10px;
    border-radius: 7px;
    border: 1px solid var(--line);
    background: #1f1f2b;
    color: var(--fg);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
  }
  .btn:hover { border-color: var(--acc); }
  .segs {
    max-height: 220px;
    overflow-y: auto;
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .seg { display: flex; gap: 8px; font-size: 12px; }
  .seg .ts { color: var(--acc); min-width: 44px; font-family: ui-monospace, monospace; }
  .empty { color: var(--mut); font-size: 12.5px; padding: 12px; text-align: center; }
</style>
</head>
<body>
<div id="root"><div class="empty">Waiting for Cutso MCP data...</div></div>
<script>
(function () {
  var root = document.getElementById("root");
  var rpcSeq = 1;

  function send(msg) {
    try { window.parent.postMessage(msg, "*"); } catch (e) {}
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }

  function fmt(sec) {
    var n = Math.max(0, Math.round(Number(sec) || 0));
    var h = Math.floor(n / 3600);
    var m = Math.floor((n % 3600) / 60);
    var r = n % 60;
    if (h > 0) return h + ":" + String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
    return m + ":" + String(r).padStart(2, "0");
  }

  function badgeCls(st) {
    if (st === "ready" || st === "completed" || st === "published") return "ok";
    if (st === "failed" || st === "cancelled") return "bad";
    return "warn";
  }

  function openExternal(url) {
    if (!url) return;
    send({ jsonrpc: "2.0", id: ++rpcSeq, method: "ui/open-link", params: { url: url } });
  }

  function renderClipCard(c) {
    var tags = c.hashtags ? '<div class="meta">' + esc(c.hashtags) + "</div>" : "";
    var desc = c.description ? '<div class="meta">' + esc(c.description) + "</div>" : "";
    var reason = c.reason ? '<div class="meta">' + esc(c.reason) + "</div>" : "";
    return '<div class="card">' +
      '<div class="row"><div class="title">' + esc(c.title || "Clip") + '</div>' +
      '<span class="badge">' + esc(c.score != null ? c.score + "/10" : "-") + "</span></div>" +
      '<div class="meta mono">' + fmt(c.start) + " – " + fmt(c.end) + " (" + Math.max(1, Math.round((c.end || 0) - (c.start || 0))) + "s) · ID " + esc(c.id || "") + "</div>" +
      desc + tags + reason +
    "</div>";
  }

  function renderRenderCard(r) {
    var st = r.status || "queued";
    var info = [];
    if (r.duration) info.push(fmt(r.duration));
    if (r.size) info.push((r.size / 1e6).toFixed(1) + " MB");
    var stLabel = st === "queued" && r.queue_position
      ? "queued (" + r.queue_position + "/" + (r.queue_total || r.queue_position) + ")"
      : st;
    var player = st === "completed" && r.public_url
      ? '<video controls playsinline preload="metadata" src="' + esc(r.public_url) + '"></video>' +
        '<button type="button" class="btn" data-open="' + esc(r.public_url) + '">Open / Download MP4 ↗</button>'
      : (st === "completed" ? '<div class="meta">Completed (configure HTTPS/CUTSO_PUBLIC_URL for inline preview)</div>' : "");
    var warnHtml = Array.isArray(r.warnings) && r.warnings.length
      ? '<div class="meta" style="color:var(--warn)">! ' + esc(r.warnings.join(" · ")) + "</div>"
      : "";
    var errHtml = r.error ? '<div class="meta" style="color:var(--bad)">' + esc(r.error) + "</div>" : "";
    return '<div class="card">' +
      '<div class="row"><div class="title">' + esc(r.clip_title || ("Render " + (r.id || ""))) + '</div>' +
      '<span class="badge ' + badgeCls(st) + '">' + esc(stLabel) + "</span></div>" +
      '<div class="meta mono">render: ' + esc(r.id || "") + (info.length ? " · " + esc(info.join(" · ")) : "") + "</div>" +
      player + warnHtml + errHtml +
    "</div>";
  }

  function renderPayload(data) {
    if (!data || typeof data !== "object") {
      root.innerHTML = '<div class="empty">No structured data available.</div>';
      return;
    }

    function progressBarHtml(item) {
      if (item.progress == null) return "";
      var pct = Math.max(0, Math.min(100, Number(item.progress) || 0));
      var eta = item.estimated_remaining_seconds > 0 ? " · ~" + item.estimated_remaining_seconds + "s" : "";
      var qInfo = item.queue_position ? " (queue " + item.queue_position + "/" + (item.queue_total || item.queue_position) + ")" : "";
      var msg = item.message ? esc(item.message) + " · " : "";
      return '<div style="margin-top:6px;background:#222230;border-radius:999px;height:5px;overflow:hidden"><div style="height:100%;width:' + pct + '%;background:var(--acc)"></div></div>' +
        '<div class="meta">' + msg + pct + "%" + esc(qInfo) + eta + "</div>";
    }

    if (Array.isArray(data.drafts) || Array.isArray(data.videos)) {
      var list = data.drafts || data.videos;
      var label = data.drafts ? "MCP Drafts" : "Workspace Videos";
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Cutso · ' + label + '</span><span class="sub">' + list.length + ' items</span></div>' +
        (list.length
          ? '<div class="grid">' + list.map(function (v) {
              var st = v.status || "pending";
              var inProg = st === "queued" || st === "downloading" || st === "transcribing" || st === "selecting";
              var stLabel = st === "queued" && v.queue_position
                ? "queued (" + (v.queue_stage || "queue") + " " + v.queue_position + "/" + (v.queue_total || v.queue_position) + ")"
                : st;
              var warnLine = v.warning ? '<div class="meta" style="color:var(--warn)">! ' + esc(v.warning) + '</div>' : "";
              return '<div class="card">' +
                '<div class="row"><div class="title">' + esc(v.title || "Untitled") + '</div>' +
                '<span class="badge ' + badgeCls(st) + '">' + esc(stLabel) + '</span></div>' +
                '<div class="meta">' + esc(v.author || "") + (v.duration ? " · " + fmt(v.duration) : "") +
                (v.analysis_engine ? " · engine: " + esc(v.analysis_engine) : "") + '</div>' +
                '<div class="meta mono">ID: ' + esc(v.video_id) + (v.clips_count != null ? " · " + v.clips_count + " clips" : "") + '</div>' +
                (inProg ? progressBarHtml(v) : "") + warnLine +
              "</div>";
            }).join("") + "</div>"
          : '<div class="empty">No items found.</div>');
    } else if (data.job_id && (data.kind || data.video || data.render)) {
      var jst = data.status || "running";
      var ent = data.render ? renderRenderCard(Object.assign({ id: data.render.render_id }, data.render)) : "";
      var vidMeta = data.video ? '<div class="meta">Video: ' + esc(data.video.title || data.video.video_id) + ' (' + esc(data.video.status) + ')</div>' : "";
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Cutso · Job ' + esc(data.job_id) + '</span><span class="badge ' + badgeCls(data.completed && jst === "done" ? "completed" : jst) + '">' + esc(jst) + '</span></div>' +
        '<div class="card">' + progressBarHtml(data) + vidMeta + '</div>' + ent;
    } else if (data.video_id && !data.transcript && !Array.isArray(data.clips) && !Array.isArray(data.renders) && data.progress != null) {
      root.innerHTML = '<div class="hdr"><span class="brand">✂ ' + esc(data.title || "Video") + '</span><span class="badge ' + badgeCls(data.status) + '">' + esc(data.status) + '</span></div>' +
        '<div class="card"><div class="meta mono">ID: ' + esc(data.video_id) + (data.clips_count != null ? " · " + data.clips_count + " clips" : "") + '</div>' + progressBarHtml(data) + '</div>';
    } else if (data.transcript && data.video_id) {
      var segs = (data.transcript.segments || []).slice(0, 60);
      var clips = Array.isArray(data.existing_clips) ? data.existing_clips : [];
      var vWarn = data.warning ? '<div class="meta" style="color:var(--warn)">! ' + esc(data.warning) + '</div>' : "";
      root.innerHTML = '<div class="hdr"><span class="brand">✂ ' + esc(data.title || "Video") + '</span>' +
        '<span class="badge ' + badgeCls(data.status) + '">' + esc(data.status) + (data.analysis_engine ? " · " + esc(data.analysis_engine) : "") + '</span></div>' +
        '<div class="meta">' + esc(data.author || "") + (data.duration ? " · " + fmt(data.duration) : "") +
        " · transcript source: " + esc(data.transcript.source || "none") + " (" + (data.transcript.segments_count || 0) + " segments)</div>" +
        vWarn +
        (segs.length ? '<div class="segs">' + segs.map(function (s) {
          return '<div class="seg"><span class="ts">' + fmt(s.start) + '</span><span>' + esc(s.text) + '</span></div>';
        }).join("") + "</div>" : "") +
        (clips.length ? '<div style="margin-top:10px;font-weight:600">Clips (' + clips.length + ')</div><div class="grid" style="margin-top:6px">' + clips.map(renderClipCard).join("") + "</div>" : "");
    } else if (Array.isArray(data.clips)) {
      var sortTxt = data.sort ? " · sort: " + esc(data.sort) : "";
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Clips (' + data.clips.length + ')</span><span class="sub">' +
        (data.analysis_engine ? "engine: " + esc(data.analysis_engine) : "") + sortTxt + '</span></div>' +
        (data.clips.length ? '<div class="grid">' + data.clips.map(renderClipCard).join("") + '</div>' : '<div class="empty">No clips found.</div>');
    } else if (Array.isArray(data.renders)) {
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Exports (' + data.renders.length + ')</span></div>' +
        (data.renders.length ? '<div class="grid">' + data.renders.map(renderRenderCard).join("") + '</div>' : '<div class="empty">No renders found.</div>');
    } else if (data.clip_id && (data.file_url !== undefined || data.public_url !== undefined)) {
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Render MP4</span></div>' + renderRenderCard(data);
    } else if (Array.isArray(data.posts)) {
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Schedule (' + data.posts.length + ')</span></div>' +
        (data.posts.length ? '<div class="grid">' + data.posts.map(function (p) {
          return '<div class="card">' +
            '<div class="row"><div class="title">' + esc(p.title || "Post") + '</div>' +
            '<span class="badge ' + badgeCls(p.status) + '">' + esc(p.status) + '</span></div>' +
            '<div class="meta">' + esc(p.network || p.provider || "") + (p.scheduled_at ? " · " + new Date(p.scheduled_at * 1000).toLocaleString() : "") + '</div>' +
            (p.error ? '<div class="meta" style="color:var(--bad)">' + esc(p.error) + '</div>' : "") +
          "</div>";
        }).join("") + '</div>' : '<div class="empty">No scheduled posts.</div>');
    } else {
      root.innerHTML = '<div class="card"><pre class="mono" style="margin:0;white-space:pre-wrap">' + esc(JSON.stringify(data, null, 2)) + "</pre></div>";
    }

    root.querySelectorAll("[data-open]").forEach(function (b) {
      b.onclick = function () { openExternal(b.getAttribute("data-open")); };
    });
    notifySize();
  }

  function notifySize() {
    send({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { height: Math.ceil(document.documentElement.scrollHeight) }
    });
  }

  window.addEventListener("message", function (ev) {
    var msg = ev && ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.id === 1 && msg.result) {
      send({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
      return;
    }
    if (msg.method === "ui/notifications/tool-result" && msg.params) {
      var payload = msg.params.structuredContent;
      if (!payload && Array.isArray(msg.params.content) && msg.params.content[0] && msg.params.content[0].text) {
        try { payload = JSON.parse(msg.params.content[0].text); } catch (e) {}
      }
      if (payload) renderPayload(payload);
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(notifySize).observe(document.body);
  }

  send({
    jsonrpc: "2.0",
    id: 1,
    method: "ui/initialize",
    params: {
      appInfo: { name: "cutso-panel", version: "0.3.0" },
      appCapabilities: {},
      protocolVersion: "2026-01-26"
    }
  });
})();
</script>
</body>
</html>`;
}

function sendMcpUnauthorized(req: Request, res: Response, rpcId: string | number | null = null, isJsonRpc = false): void {
  const origin = auth.getRequestOrigin(req);
  res.setHeader(
    "WWW-Authenticate",
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp:tools mcp:resources"`
  );
  if (isJsonRpc) {
    res.status(401).json({
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32001, message: "Authentication required. Connect via OAuth or MCP Bearer token." },
    });
    return;
  }
  res.status(401).json({
    error: "Missing or invalid MCP token. Connect via OAuth or create a token in Settings > MCP.",
  });
}

const MCP_TOOLS_HASH = sha256(JSON.stringify(MCP_TOOLS)).slice(0, 12);
const sseStreams = new Map<string, { userId: number; sessionId: string | null; res: Response }>();
const sessionToolsHash = new Map<string, string>();

export function notifyToolsListChanged(userId?: number): number {
  const payload = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  let sent = 0;
  for (const [streamId, entry] of sseStreams.entries()) {
    if (userId !== undefined && entry.userId !== userId) continue;
    try {
      entry.res.write(`event: message\ndata: ${payload}\n\n`);
      sent++;
    } catch {
      sseStreams.delete(streamId);
    }
  }
  return sent;
}

export function mountMcpRoutes(app: Express): void {
  app.options("/mcp", (req: Request, res: Response) => {
    setMcpCorsHeaders(req, res);
    res.status(204).end();
  });

  app.get("/mcp", (req: Request, res: Response) => {
    setMcpCorsHeaders(req, res);
    const authCtx = authenticateMcpRequest(req);
    if (!authCtx) {
      sendMcpUnauthorized(req, res, null, false);
      return;
    }
    const accept = String(req.headers.accept || "");
    if (accept.includes("text/event-stream")) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      const rawSid = String(req.headers["mcp-session-id"] || "").trim();
      const sid = rawSid ? resolveSessionId(rawSid) : null;
      const streamId = newId();
      sseStreams.set(streamId, { userId: authCtx.userId, sessionId: sid, res });
      res.write(
        `event: ready\ndata: ${JSON.stringify({ server: "Cutso MCP", tools: MCP_TOOLS.length, tools_hash: MCP_TOOLS_HASH })}\n\n`
      );
      if (sid) {
        const knownHash = sessionToolsHash.get(sid);
        if (knownHash && knownHash !== MCP_TOOLS_HASH) {
          sessionToolsHash.set(sid, MCP_TOOLS_HASH);
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`);
        }
      }
      const timer = setInterval(() => {
        res.write(": ping\n\n");
      }, 25000);
      req.on("close", () => {
        clearInterval(timer);
        sseStreams.delete(streamId);
      });
      return;
    }
    res.json({
      name: "Cutso MCP",
      version: "0.4.0",
      tools_hash: MCP_TOOLS_HASH,
      endpoint: `${auth.getRequestOrigin(req)}/mcp`,
      tools: MCP_TOOLS.map((t) => t.name),
    });
  });

  app.delete("/mcp", (req: Request, res: Response) => {
    setMcpCorsHeaders(req, res);
    const authCtx = authenticateMcpRequest(req);
    if (!authCtx) {
      sendMcpUnauthorized(req, res, null, false);
      return;
    }
    const sid = String(req.headers["mcp-session-id"] || "").trim();
    if (sid) {
      disconnectMcpSession(authCtx.userId, sid);
    }
    res.json({ ok: true });
  });

  app.post("/mcp", async (req: Request, res: Response) => {
    setMcpCorsHeaders(req, res);
    const authCtx = authenticateMcpRequest(req);
    if (!authCtx) {
      sendMcpUnauthorized(req, res, req.body?.id ?? null, true);
      return;
    }

    const rawIncomingSid = String(req.headers["mcp-session-id"] || "").trim();
    const incomingSid = rawIncomingSid ? resolveSessionId(rawIncomingSid) : "";
    const rpc = req.body as {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };

    const method = typeof rpc?.method === "string" ? rpc.method : "";
    const id = rpc?.id ?? null;
    const requiredScope = method.startsWith("tools/") || method.startsWith("tasks/")
      ? "mcp:tools" : method.startsWith("resources/") ? "mcp:resources" : null;
    if (requiredScope && authCtx.oauthScope && !authCtx.oauthScope.includes(requiredScope)) {
      res.status(403).json({ jsonrpc: "2.0", id, error: { code: -32000, message: "Insufficient OAuth scope." } });
      return;
    }

    if (incomingSid && method !== "initialize") {
      const existing = db.mcpSessions.get(incomingSid);
      if (!existing || existing.user_id !== authCtx.userId) {
        res.status(404).json({
          jsonrpc: "2.0",
          id,
          error: { code: -32002, message: "MCP session disconnected. Please reconnect." },
        });
        return;
      }
      existing.last_seen = now();
      db.mcpSessions.update(existing);
    }

    if (method === "notifications/initialized") {
      res.status(202).end();
      return;
    }

    if (method === "initialize") {
      const params = rpc.params || {};
      const clientInfo = (params.clientInfo || {}) as { name?: string; version?: string };
      const clientName = String(clientInfo.name || "MCP Client").trim().slice(0, 60) || "MCP Client";
      const key = normalizeMcpClientKey(authCtx.userId, authCtx.tokenId, authCtx.tokenLabel, clientName);
      const ts = now();

      const sid = `mcp_${newId()}`;
      transaction(() => {
        let earliestConnectedAt = ts;
        const oldMatchingIds: string[] = [];
        for (const [oldId, s] of [...db.mcpSessions.entries()]) {
          if (normalizeMcpClientKey(s.user_id, s.token_id, s.token_label, s.client_name) === key) {
            earliestConnectedAt = Math.min(earliestConnectedAt, s.connected_at || ts);
            oldMatchingIds.push(oldId);
            db.mcpSessions.delete(oldId);
          }
        }

        for (const oldId of oldMatchingIds) {
          onCommit(() => aliasSessionId(oldId, sid));
        }

        db.mcpSessions.set(sid, {
          id: sid,
          user_id: authCtx.userId,
          token_id: authCtx.tokenId,
          token_label: authCtx.tokenLabel,
          client_name: clientName,
          client_version: String(clientInfo.version || "1.0").slice(0, 30),
          user_agent: String(req.headers["user-agent"] || "").slice(0, 120),
          last_tool: "initialize",
          connected_at: earliestConnectedAt,
          last_seen: ts,
        });
        onCommit(() => sessionToolsHash.set(sid, MCP_TOOLS_HASH));
        cleanupUserMcpSessions(authCtx.userId);
      });
      const supportedVersions = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
      const requestedVersion = String(params.protocolVersion || "").trim();
      const negotiatedVersion = supportedVersions.has(requestedVersion)
        ? requestedVersion
        : "2025-11-25";
      res.setHeader("Mcp-Session-Id", sid);
      res.json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: {
            tools: { listChanged: true },
            resources: { listChanged: false },
            tasks: {
              list: {},
              cancel: {},
              requests: {
                tools: {
                  call: {},
                },
              },
            },
            extensions: {
              "io.modelcontextprotocol/ui": {
                mimeTypes: [UI_MIME_TYPE],
              },
              "io.modelcontextprotocol/tasks": {},
            },
          },
          serverInfo: {
            name: "Cutso",
            version: "0.4.0",
          },
        },
      });
      return;
    }

    if (method === "ping") {
      res.json({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      if (incomingSid && db.mcpSessions.has(incomingSid)) {
        const s = db.mcpSessions.get(incomingSid)!;
        s.last_tool = "tools/list";
        s.last_seen = now();
        db.mcpSessions.update(s);
        sessionToolsHash.set(incomingSid, MCP_TOOLS_HASH);
      }
      res.json({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
      return;
    }

    if (method === "tasks/get") {
      try {
        const taskId = String(rpc.params?.taskId || "");
        if (!taskId) throw new Error("taskId is required");
        const rec = resolveUserTaskRecord(authCtx.userId, taskId, auth.getRequestOrigin(req));
        const st = inspectMcpTaskState(rec);
        res.json({
          jsonrpc: "2.0",
          id,
          result: {
            ...st.task,
            _meta: {
              progress: st.progress,
              estimated_remaining_seconds: st.estimated_remaining_seconds,
              ...(st.task.status === "completed" && st.snapshot ? { result: st.snapshot } : {}),
            },
          },
        });
      } catch (err) {
        res.json({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: err instanceof Error ? err.message : "task not found",
          },
        });
      }
      return;
    }

    if (method === "tasks/list") {
      pruneExpiredTasks();
      const items = new Map<string, ReturnType<typeof inspectMcpTaskState>["task"]>();
      for (const rec of mcpTasks.values()) {
        if (rec.userId === authCtx.userId) {
          items.set(rec.taskId, inspectMcpTaskState(rec).task);
        }
      }
      for (const job of db.jobs.values()) {
        if (job.user_id === authCtx.userId && !items.has(job.id)) {
          const rec = resolveUserTaskRecord(authCtx.userId, job.id, auth.getRequestOrigin(req));
          items.set(job.id, inspectMcpTaskState(rec).task);
        }
      }
      const sorted = [...items.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 50);
      res.json({ jsonrpc: "2.0", id, result: { tasks: sorted } });
      return;
    }

    if (method === "tasks/cancel") {
      try {
        const taskId = String(rpc.params?.taskId || "");
        if (!taskId) throw new Error("taskId is required");
        const rec = resolveUserTaskRecord(authCtx.userId, taskId, auth.getRequestOrigin(req));
        rec.cancelled = true;
        rec.lastUpdatedAt = new Date().toISOString();
        if (rec.renderId) {
          try {
            services.cancelQueueItem("render", rec.renderId, auth.isAdmin(authCtx.userId), rec.jobId ?? undefined);
          } catch {
            // ignore if no longer queued
          }
        }
        if (rec.videoId) {
          const cancelledVideo = services.cancelQueueItem(
            "video",
            rec.videoId,
            auth.isAdmin(authCtx.userId),
            rec.jobId ?? undefined
          );
          if (!cancelledVideo) {
            try {
              services.skipTranscription(rec.videoId, authCtx.userId);
            } catch {
              // ignore if not transcribing
            }
          }
        }
        mcpTasks.set(rec.taskId, rec);
        const st = inspectMcpTaskState(rec);
        res.json({ jsonrpc: "2.0", id, result: st.task });
      } catch (err) {
        res.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: err instanceof Error ? err.message : "task not found" },
        });
      }
      return;
    }

    if (method === "tasks/result") {
      try {
        const taskId = String(rpc.params?.taskId || "");
        if (!taskId) throw new Error("taskId is required");
        const reqOrigin = auth.getRequestOrigin(req);
        const rec = resolveUserTaskRecord(authCtx.userId, taskId, reqOrigin);
        if (rec.jobId && db.jobs.has(rec.jobId) && !rec.cancelled) {
          await services.waitForJob(rec.jobId, authCtx.userId, { timeout_seconds: 55, reqOrigin });
        }
        const st = inspectMcpTaskState(rec);
        const payload = st.snapshot ?? {
          taskId: rec.taskId,
          status: st.task.status,
          message: st.task.statusMessage,
        };
        const isErr = st.task.status === "failed" || st.task.status === "cancelled";
        res.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: isErr ? st.task.statusMessage : JSON.stringify(payload, null, 2),
              },
            ],
            ...(isErr ? {} : { structuredContent: payload }),
            isError: isErr,
            _meta: { [RELATED_TASK_META_KEY]: { taskId: rec.taskId } },
          },
        });
      } catch (err) {
        res.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: err instanceof Error ? err.message : "task not found" },
        });
      }
      return;
    }

    if (method === "tools/call") {
      const params = rpc.params || {};
      const toolName = String(params.name || "");
      const toolArgs = (params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as Record<string, unknown>;
      const taskParam =
        params.task && typeof params.task === "object"
          ? (params.task as { ttl?: number })
          : null;
      const rpcMeta = (params._meta && typeof params._meta === "object"
        ? params._meta
        : {}) as { progressToken?: string | number };
      const progressToken = rpcMeta.progressToken;
      const wantsSse =
        progressToken !== undefined &&
        String(req.headers.accept || "").toLowerCase().includes("text/event-stream");

      if (incomingSid && db.mcpSessions.has(incomingSid)) {
        const s = db.mcpSessions.get(incomingSid)!;
        s.last_tool = toolName;
        s.last_seen = now();
        db.mcpSessions.update(s);
      }

      const reqOrigin = auth.getRequestOrigin(req);

      if (taskParam) {
        const createdIso = new Date().toISOString();
        const ttl = typeof taskParam.ttl === "number" && taskParam.ttl > 0 ? taskParam.ttl : 3_600_000;
        const cleanArgs = { ...toolArgs, wait_seconds: 0 };
        try {
          const out = await executeMcpTool(authCtx.userId, toolName, cleanArgs, reqOrigin);
          const jobId = typeof out.job_id === "string" ? out.job_id : undefined;
          const taskId = jobId || `task_${newId()}`;
          const rec: McpTaskRecord = {
            taskId,
            userId: authCtx.userId,
            toolName,
            jobId,
            videoId: typeof out.video_id === "string" ? out.video_id : undefined,
            renderId: typeof out.render_id === "string" ? out.render_id : undefined,
            reqOrigin,
            createdAt: createdIso,
            lastUpdatedAt: createdIso,
            ttl,
            pollInterval: 3000,
            cancelled: false,
            directResult: jobId ? undefined : out,
          };
          mcpTasks.set(taskId, rec);
          const st = inspectMcpTaskState(rec);
          res.json({
            jsonrpc: "2.0",
            id,
            result: {
              task: st.task,
              _meta: { [RELATED_TASK_META_KEY]: { taskId } },
            },
          });
        } catch (err) {
          const taskId = `task_${newId()}`;
          const msg = err instanceof Error ? err.message : "error running MCP task";
          const rec: McpTaskRecord = {
            taskId,
            userId: authCtx.userId,
            toolName,
            reqOrigin,
            createdAt: createdIso,
            lastUpdatedAt: createdIso,
            ttl,
            pollInterval: 3000,
            cancelled: false,
            directError: msg,
          };
          mcpTasks.set(taskId, rec);
          const st = inspectMcpTaskState(rec);
          res.json({
            jsonrpc: "2.0",
            id,
            result: {
              task: st.task,
              _meta: { [RELATED_TASK_META_KEY]: { taskId } },
            },
          });
        }
        return;
      }

      if (wantsSse) {
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
      }

      const emitProgress = wantsSse
        ? (progress: number, message: string) => {
            res.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: { progressToken, progress, total: 100, message },
              })}\n\n`
            );
          }
        : undefined;

      const sendFinal = (payload: Record<string, unknown>) => {
        if (wantsSse) {
          res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          res.end();
        } else {
          res.json(payload);
        }
      };

      try {
        const out = await executeMcpTool(authCtx.userId, toolName, toolArgs, reqOrigin, emitProgress);
        sendFinal({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
            structuredContent: out,
            isError: false,
          },
        });
      } catch (err) {
        sendFinal({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : "error executing MCP tool",
              },
            ],
            isError: true,
          },
        });
      }
      return;
    }

    if (method === "resources/list") {
      res.json({
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: UI_PANEL_URI,
              name: "Cutso Studio Inline",
              description: "Interactive preview of clips, transcripts, MP4 renders, and schedule in chat (MCP Apps).",
              mimeType: UI_MIME_TYPE,
            },
            {
              uri: "cutso://drafts",
              name: "Drafts waiting for MCP",
              mimeType: "application/json",
            },
            {
              uri: "cutso://videos",
              name: "All workspace videos",
              mimeType: "application/json",
            },
          ],
        },
      });
      return;
    }

    if (method === "resources/read") {
      const uri = String(rpc.params?.uri || "");
      const reqOrigin = auth.getRequestOrigin(req);
      if (uri === UI_PANEL_URI) {
        res.json({
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri: UI_PANEL_URI,
                mimeType: UI_MIME_TYPE,
                text: buildMcpAppHtml(),
                _meta: {
                  ui: {
                    prefersBorder: true,
                    csp: {
                      connectDomains: [],
                      resourceDomains: reqOrigin ? [reqOrigin] : [],
                      frameDomains: [],
                    },
                  },
                },
              },
            ],
          },
        });
        return;
      }
      const payload =
        uri === "cutso://drafts"
          ? await executeMcpTool(authCtx.userId, "list_drafts", {}, reqOrigin)
          : await executeMcpTool(authCtx.userId, "list_videos", {}, reqOrigin);
      res.json({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(payload, null, 2) }],
        },
      });
      return;
    }

    res.status(400).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "Unsupported method." },
    });
  });
}
