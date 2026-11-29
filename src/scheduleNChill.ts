import { openAsBlob } from "node:fs";
import path from "node:path";
import type { Provider, PublishResult } from "./providers.js";
import type { Account, Post, PublishingChannel } from "./models.js";

const API_URL = "https://schedulenchill.com/api";
const MULTIPART_LIMIT = 10_000_000;
const keyError = "Use a Schedule & Chill API key with read, write, and publish permissions.";

class ApiError extends Error {
  constructor(readonly status: number, detail: string) {
    const label = `Schedule & Chill (${status})`;
    super(status === 401 || status === 403 ? keyError : [label, detail].filter(Boolean).join(": "));
  }

  get retryable(): boolean {
    return this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

async function request<T>(apiKey: string, endpoint: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set("Authorization", `Bearer ${apiKey}`);
  headers.set("Accept", "application/json");
  const res = await fetch(`${API_URL}${endpoint}`, {
    ...options,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new ApiError(res.status, "");
    const body = await res.json().catch(() => null) as { message?: string; error?: { problem?: string } } | null;
    const detail = body?.error?.problem || body?.message;
    throw new ApiError(res.status, typeof detail === "string" ? detail.replaceAll(apiKey, "[redacted]").slice(0, 350) : "");
  }
  return await res.json() as T;
}

function postJson(body: object): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

interface SocialAccount {
  id: number;
  platform: string;
  account_name?: string | null;
  username?: string | null;
  is_active: boolean;
}

interface AccountList {
  accounts?: SocialAccount[];
  count?: number;
  last_page?: number;
}

interface AccountPage extends AccountList {
  data?: SocialAccount[] | AccountList;
}

function validId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

async function syncChannels(apiKey: string): Promise<PublishingChannel[]> {
  const channels = new Map<string, PublishingChannel>();
  let lastPage = 1;
  for (let page = 1; page <= lastPage; page++) {
    const result = await request<SocialAccount[] | AccountPage>(apiKey, `/accounts?per_page=200&page=${page}`);
    const envelope = Array.isArray(result) ? undefined : result;
    const data = envelope?.data;
    const nested = Array.isArray(data) ? undefined : data;
    const accounts = Array.isArray(result) ? result
      : Array.isArray(envelope?.accounts) ? envelope.accounts
      : Array.isArray(data) ? data : nested?.accounts;
    if (!Array.isArray(accounts)) {
      if (page === 1 && (envelope?.count ?? nested?.count) === 0) return [];
      throw new Error("Schedule & Chill returned an invalid account list.");
    }
    const finalPage = envelope?.last_page ?? nested?.last_page;
    if (validId(finalPage)) lastPage = finalPage;
    for (const account of accounts) {
      if (!account?.is_active || !validId(account.id) || typeof account.platform !== "string") continue;
      const identifier = account.platform.trim().toLowerCase();
      if (!identifier) continue;
      const id = String(account.id);
      const profile = account.username?.trim() || undefined;
      channels.set(id, { id, identifier, name: account.account_name?.trim() || profile || identifier, profile });
    }
  }
  return [...channels.values()];
}

interface UploadSession {
  upload_id: string;
  chunk_size: number;
}

interface UploadProgress {
  received_bytes: number;
}

async function uploadInChunks(apiKey: string, video: Blob, filename: string): Promise<{ id: number }> {
  const session = await request<UploadSession>(apiKey, "/media/uploads", postJson({
    filename,
    mime_type: video.type,
    size_bytes: video.size,
  }));
  if (!session?.upload_id || !validId(session.chunk_size)) {
    throw new Error("Schedule & Chill returned an invalid upload session.");
  }
  const endpoint = `/media/uploads/${encodeURIComponent(session.upload_id)}`;
  let offset = 0;
  let retried = false;
  while (offset < video.size) {
    const end = Math.min(offset + session.chunk_size, video.size);
    let progress: UploadProgress;
    try {
      progress = await request<UploadProgress>(apiKey, `${endpoint}?offset=${offset}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/octet-stream" },
        body: video.slice(offset, end),
      });
    } catch (error) {
      if (retried || (error instanceof ApiError && !error.retryable && error.status !== 409)) throw error;
      progress = await request<UploadProgress>(apiKey, endpoint);
      if (progress?.received_bytes === offset) {
        retried = true;
        continue;
      }
    }
    if (progress?.received_bytes !== end) throw new Error("Schedule & Chill returned an invalid upload offset.");
    offset = end;
    retried = false;
  }
  return request(apiKey, `${endpoint}/complete`, { method: "POST" });
}

async function uploadVideo(apiKey: string, videoPath: string): Promise<number> {
  const video = await openAsBlob(videoPath, { type: "video/mp4" });
  const filename = path.basename(videoPath);
  let media: { id: number };
  if (video.size > MULTIPART_LIMIT) {
    media = await uploadInChunks(apiKey, video, filename);
  } else {
    const body = new FormData();
    body.append("file", video, filename);
    media = await request(apiKey, "/media", { method: "POST", body });
  }
  if (!validId(media?.id)) throw new Error("Schedule & Chill returned no media ID.");
  return media.id;
}

interface RemotePost {
  id: number;
  status?: string;
  error_message?: string | null;
  social_accounts?: RemotePostAccount[];
  socialAccounts?: RemotePostAccount[];
}

interface RemotePostAccount {
  id: number;
  pivot?: { status: string; platform_url?: string | null; error_message?: string | null };
}

export const tiktokPrivacyRequired = "Choose who can view each Schedule & Chill TikTok post.";
const privacyLevels = new Set(["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"]);

export async function getTikTokPostingOptions(account: Account, channelId: string) {
  const id = Number(channelId);
  if (account.provider !== ScheduleNChillProvider.id || !validId(id) ||
    !account.channels?.some((channel) => channel.id === channelId && channel.identifier === "tiktok")) {
    throw new Error("account not found");
  }

  const { api_key } = JSON.parse(account.credentials) as Record<string, string>;
  const response = await fetch("https://schedulenchill.com/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${api_key}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "get_tiktok_creator_info", arguments: { account_id: id } },
    }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401 || response.status === 403) throw new Error(keyError);
  if (!response.ok) throw new Error("Could not load TikTok posting options.");
  try {
    const body = await response.text();
    const reply = JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body);
    const result = reply.result;
    const info = result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? "null");
    if (result?.isError || info?.account_id !== id || !Array.isArray(info?.privacy_level_options) ||
      typeof info.can_post !== "boolean") throw new Error();
    const publishable = info.publishable_privacy_levels;
    return {
      privacy_levels: info.privacy_level_options.filter((level: string) =>
        privacyLevels.has(level) && (!Array.isArray(publishable) || publishable.includes(level))) as string[],
      can_post: info.can_post as boolean,
      max_duration: typeof info.max_video_post_duration_sec === "number" ? info.max_video_post_duration_sec : null,
    };
  } catch {
    throw new Error("Could not load TikTok posting options.");
  }
}

export async function setTikTokPostPrivacy(
  account: Account, channels: Post["channels"], choices: unknown, duration: number | null | undefined
): Promise<void> {
  if (account.provider !== ScheduleNChillProvider.id || !channels) return;
  const tiktok = channels.filter((channel) => channel.identifier === "tiktok");
  const levels = choices && typeof choices === "object" ? choices as Record<string, unknown> : {};
  for (const channel of tiktok) {
    const level = levels[channel.id];
    if (typeof level !== "string" || !privacyLevels.has(level)) throw new Error(tiktokPrivacyRequired);
    const options = await getTikTokPostingOptions(account, channel.id);
    if (!options.can_post) throw new Error("This TikTok account cannot publish right now.");
    if (!options.privacy_levels.includes(level)) throw new Error(tiktokPrivacyRequired);
    if (duration && options.max_duration && duration > options.max_duration) {
      throw new Error("The clip exceeds this TikTok account's maximum video duration.");
    }
    channel.privacy_level = level;
  }
}

export const ScheduleNChillProvider: Provider = {
  id: "schedule-n-chill",
  name: "Schedule & Chill",
  kind: "external",
  networks: [],
  fields: [{ key: "api_key", label: "API key", secret: true, help: "" }],
  notes: "Connect your social channels in Schedule & Chill, then sync them here with an API key.",
  validateCredentials(creds) {
    if (typeof creds.api_key !== "string" || !creds.api_key.trim()) throw new Error(keyError);
  },
  async syncChannels(creds) {
    creds.api_key = creds.api_key.trim();
    return syncChannels(creds.api_key);
  },
  async publish(videoPath, title, description, creds, _network, _publicUrl, targetChannels) {
    const accountIds = targetChannels?.map((channel) => Number(channel.id)) ?? [];
    if (!accountIds.length || !accountIds.every(validId)) throw new Error("Select at least one connected channel.");
    const platformOptions = (targetChannels || []).filter((channel) => channel.identifier === "tiktok").map((channel) => {
      if (!channel.privacy_level || !privacyLevels.has(channel.privacy_level)) throw new Error(tiktokPrivacyRequired);
      return { account_id: Number(channel.id), options: { privacy_level: channel.privacy_level } };
    });
    const content = [title.trim(), description.trim()].filter(Boolean).join("\n\n") || "Cutso";
    const mediaId = await uploadVideo(creds.api_key, videoPath);
    const createPost = postJson({ content, account_ids: accountIds, media_ids: [mediaId], publish_now: true,
      ...(platformOptions.length ? { platform_options: platformOptions } : {}),
    });
    let post: RemotePost;
    try {
      post = await request<RemotePost>(creds.api_key, "/posts", createPost);
    } catch (error) {
      if (error instanceof ApiError && error.status < 500 && error.status !== 408) throw error;
      throw new Error("Schedule & Chill did not confirm the post. Check the provider before retrying.", { cause: error });
    }
    if (!validId(post?.id)) throw new Error("Schedule & Chill did not confirm the post. Check the provider before retrying.");
    return { id: String(post.id), url: "", pending: true };
  },
  async checkPublishStatus(id, creds, targetChannels) {
    let post: RemotePost;
    try {
      post = await request(creds.api_key, `/posts/${encodeURIComponent(id)}`);
    } catch (error) {
      if (!(error instanceof ApiError) || error.retryable) throw error;
      return { id, url: "", failed: true, error: error.message };
    }
    const result: PublishResult = { id, url: "" };
    const accounts = new Map((post.social_accounts ?? post.socialAccounts ?? [])
      .map((account) => [String(account.id), account.pivot]));
    const deliveries = targetChannels.map((channel) => ({ channel, delivery: accounts.get(channel.id) }));
    if (deliveries.some(({ delivery }) =>
      delivery ? delivery.status === "pending" || delivery.status === "publishing" : post.status === "scheduled"
    )) return { ...result, pending: true };

    const published = deliveries.filter(({ delivery }) => delivery?.status === "published");
    result.url = published.find(({ delivery }) => delivery?.platform_url)?.delivery?.platform_url || "";
    const failures = deliveries.filter(({ delivery }) => delivery?.status !== "published");
    if (failures.length) {
      result.failed = !published.length;
      result.error = failures.map(({ channel, delivery }) =>
        `${channel.name}: ${delivery?.error_message || post.error_message || delivery?.status || "Delivery status unavailable"}`
      ).join(" · ");
    }
    return result;
  },
};
