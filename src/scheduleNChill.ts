import { openAsBlob } from "node:fs";
import path from "node:path";
import type { Provider, PublishResult } from "./providers.js";
import type { PublishingChannel } from "./models.js";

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

export const SCHEDULE_N_CHILL_TIKTOK_PRIVACY = "PUBLIC_TO_EVERYONE";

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
    const platformOptions = (targetChannels || []).filter((channel) => channel.identifier === "tiktok").map((channel) => ({
      account_id: Number(channel.id),
      // Keep explicitly saved visibility on older posts; default legacy posts without a choice to public.
      options: { privacy_level: channel.privacy_level || SCHEDULE_N_CHILL_TIKTOK_PRIVACY },
    }));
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
