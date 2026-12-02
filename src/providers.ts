import fs from "node:fs";
import path from "node:path";
import { assertSafeExternalUrl } from "./net.js";
import { ScheduleNChillProvider, SCHEDULE_N_CHILL_TIKTOK_PRIVACY } from "./scheduleNChill.js";
import { isSocialProviderConfigured, resolveSocialAppConfig } from "./socialOAuth.js";
import type { Account, Post, PublishingChannel } from "./store.js";

export interface ProviderField {
  key: string;
  label: string;
  secret: boolean;
  help: string;
}

export interface PublishResult {
  id: string;
  url: string;
  note?: string;
  pending?: boolean;
  failed?: boolean;
  error?: string;
}

export interface Provider {
  id: string;
  name: string;
  kind: "internal" | "external";
  networks: string[];
  fields: ProviderField[];
  notes: string;
  validateCredentials(creds: Record<string, unknown>): void;
  syncChannels?(creds: Record<string, string>): Promise<PublishingChannel[]>;
  publish(
    videoPath: string,
    title: string,
    description: string,
    creds: Record<string, string>,
    network: string,
    publicUrl: string | null,
    targetChannels?: Array<{ id: string; identifier: string; name?: string; privacy_level?: string }>
  ): Promise<PublishResult>;
  checkPublishStatus?(
    postId: string,
    creds: Record<string, string>,
    targetChannels: NonNullable<Post["channels"]>
  ): Promise<PublishResult>;
}

const GRAPH_API = "https://graph.facebook.com/v21.0";
const TIKTOK_API = "https://open.tiktokapis.com/v2";

function defaultValidate(fields: ProviderField[], creds: Record<string, unknown>): void {
  const missing = fields
    .filter((f) => !String(creds[f.key] ?? "").trim())
    .map((f) => f.label);
  if (missing.length > 0) {
    throw new Error("missing: " + missing.join(", "));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const SECRET_CREDENTIAL_KEYS = new Set([
  "client_secret",
  "refresh_token",
  "page_token",
  "page_tokens",
  "access_token",
  "api_key",
  "secret",
]);

function redactProviderSecrets(
  text: string,
  creds: Record<string, string>,
  extraSecrets: Array<string | undefined> = []
): string {
  let out = String(text || "");
  const secrets = new Set<string>();
  for (const [k, v] of Object.entries(creds)) {
    if (SECRET_CREDENTIAL_KEYS.has(k) && typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed.length >= 4) secrets.add(trimmed);
    }
  }
  for (const s of extraSecrets) {
    if (typeof s === "string") {
      const trimmed = s.trim();
      if (trimmed.length >= 4) secrets.add(trimmed);
    }
  }
  for (const secret of secrets) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function assertSafeProviderUploadUrl(rawUrl: string): URL {
  const parsed = assertSafeExternalUrl(rawUrl);
  if (parsed.protocol !== "https:") {
    throw new Error("upload URL must use HTTPS");
  }
  return parsed;
}

const youtubeFields: ProviderField[] = [
  { key: "client_id", label: "Client ID", secret: false, help: "" },
  { key: "client_secret", label: "Client secret", secret: true, help: "" },
  {
    key: "refresh_token",
    label: "Refresh token",
    secret: true,
    help: "OAuth with the youtube.upload scope",
  },
];

const YouTubeProvider: Provider = {
  id: "youtube",
  name: "YouTube (API oficial)",
  kind: "internal",
  networks: ["youtube"],
  fields: youtubeFields,
  notes:
    "Create an app in Google Cloud (YouTube Data API v3). Unverified apps publish privately.",
  validateCredentials: (creds) => defaultValidate(youtubeFields, creds),
  async publish(videoPath, title, description, creds) {
    const app = resolveSocialAppConfig("youtube");
    const clientId = app?.client_id || creds.client_id || "";
    const clientSecret = app?.client_secret || creds.client_secret || "";
    if (!clientId || !clientSecret) {
      throw new Error("YouTube app is not configured on the server");
    }
    if (!creds.refresh_token) {
      throw new Error("YouTube account authorization is missing a refresh token");
    }
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: creds.refresh_token,
        grant_type: "refresh_token",
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!tokenRes.ok) {
      throw new Error(
        "YouTube: failed to refresh token: " +
          redactProviderSecrets((await tokenRes.text()).slice(0, 200), creds, [clientSecret])
      );
    }
    const { access_token: tok } = (await tokenRes.json()) as {
      access_token: string;
    };
    const buf = fs.readFileSync(videoPath);
    const initRes = await fetch(
      "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok}`,
          "Content-Type": "application/json",
          "X-Upload-Content-Type": "video/mp4",
          "X-Upload-Content-Length": String(buf.length),
        },
        body: JSON.stringify({
          snippet: {
            title: title.slice(0, 100),
            description: description.slice(0, 4900),
            categoryId: "28",
          },
          status: {
            privacyStatus: creds.privacy || "public",
            selfDeclaredMadeForKids: false,
          },
        }),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      }
    );
    if (!initRes.ok) {
      throw new Error(
        "YouTube: " + redactProviderSecrets((await initRes.text()).slice(0, 300), creds, [clientSecret, tok])
      );
    }
    const uploadUrl = initRes.headers.get("location");
    if (!uploadUrl) throw new Error("YouTube: missing upload URL");
    assertSafeProviderUploadUrl(uploadUrl);
    const upRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "video/mp4" },
      body: buf,
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
    });
    if (!upRes.ok) {
      throw new Error(
        "YouTube upload: " + redactProviderSecrets((await upRes.text()).slice(0, 300), creds, [clientSecret, tok])
      );
    }
    const upJson = (await upRes.json()) as { id: string };
    return {
      id: upJson.id,
      url: `https://www.youtube.com/shorts/${upJson.id}`,
    };
  },
};

const facebookFields: ProviderField[] = [
  { key: "page_id", label: "Page ID", secret: false, help: "" },
  {
    key: "page_token",
    label: "Page access token",
    secret: true,
    help: "pages_manage_posts and pages_read_engagement permissions",
  },
];

const FacebookProvider: Provider = {
  id: "facebook",
  name: "Facebook Reels (API oficial)",
  kind: "internal",
  networks: ["facebook"],
  fields: facebookFields,
  notes:
    "Publishes Reels to the Page. Requires a Meta app with approved permissions (or a test account).",
  validateCredentials: (creds) => defaultValidate(facebookFields, creds),
  async publish(videoPath, title, description, creds, _network, _publicUrl, targetChannels) {
    let pageTokens: Record<string, string> = {};
    if (creds.page_tokens) {
      try {
        pageTokens = JSON.parse(creds.page_tokens) as Record<string, string>;
      } catch {
        pageTokens = {};
      }
    }
    const allTokens = [creds.page_token, ...Object.values(pageTokens)];
    const targets = targetChannels?.length
      ? targetChannels.map((ch) => ({
          id: ch.id,
          token: pageTokens[ch.id] || creds.page_token || "",
        }))
      : [{ id: creds.page_id || "", token: creds.page_token || "" }];

    const results: PublishResult[] = [];
    const buf = fs.readFileSync(videoPath);
    for (const target of targets) {
      if (!target.id || !target.token) {
        throw new Error("Facebook: missing Page authorization");
      }
      const startRes = await fetch(`${GRAPH_API}/${target.id}/video_reels`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ upload_phase: "start", access_token: target.token }),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (!startRes.ok) {
        throw new Error(
          "Facebook (start): " + redactProviderSecrets((await startRes.text()).slice(0, 300), creds, allTokens)
        );
      }
      const { video_id: vid, upload_url: upUrl } = (await startRes.json()) as {
        video_id: string;
        upload_url: string;
      };
      assertSafeProviderUploadUrl(upUrl);
      const upRes = await fetch(upUrl, {
        method: "POST",
        headers: {
          Authorization: `OAuth ${target.token}`,
          offset: "0",
          file_size: String(buf.length),
        },
        body: buf,
        redirect: "error",
        signal: AbortSignal.timeout(120_000),
      });
      if (!upRes.ok) {
        throw new Error(
          "Facebook (upload): " + redactProviderSecrets((await upRes.text()).slice(0, 300), creds, allTokens)
        );
      }
      const finRes = await fetch(`${GRAPH_API}/${target.id}/video_reels`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          upload_phase: "finish",
          video_id: vid,
          video_state: "PUBLISHED",
          description: `${title}\n\n${description}`.trim().slice(0, 2000),
          access_token: target.token,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (!finRes.ok) {
        throw new Error(
          "Facebook (finish): " + redactProviderSecrets((await finRes.text()).slice(0, 300), creds, allTokens)
        );
      }
      results.push({ id: vid, url: `https://www.facebook.com/reel/${vid}` });
    }
    return results[0];
  },
};

const instagramFields: ProviderField[] = [
  {
    key: "ig_user_id",
    label: "Instagram account ID (Business/Creator)",
    secret: false,
    help: "",
  },
  {
    key: "access_token",
    label: "Access token",
    secret: true,
    help: "instagram_content_publish permission",
  },
];

const InstagramProvider: Provider = {
  id: "instagram",
  name: "Instagram Reels (API oficial)",
  kind: "internal",
  networks: ["instagram"],
  fields: instagramFields,
  notes:
    "Instagram downloads the video from a public URL, so Cutso must be accessible over HTTPS.",
  validateCredentials: (creds) => defaultValidate(instagramFields, creds),
  async publish(_videoPath, title, description, creds, _network, publicUrl, targetChannels) {
    if (!publicUrl || !publicUrl.startsWith("https://")) {
      throw new Error(
        "Instagram requires a publicly reachable HTTPS CUTSO_PUBLIC_URL"
      );
    }
    const tok = creds.access_token;
    const targetIds = targetChannels?.length
      ? targetChannels.map((ch) => ch.id).filter(Boolean)
      : creds.ig_user_id
        ? [creds.ig_user_id]
        : [];
    if (!targetIds.length || !tok) {
      throw new Error("Instagram: missing account authorization");
    }

    const results: PublishResult[] = [];
    for (const uid of targetIds) {
      const createRes = await fetch(`${GRAPH_API}/${uid}/media`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          media_type: "REELS",
          video_url: publicUrl,
          caption: `${title}\n\n${description}`.trim().slice(0, 2200),
          access_token: tok,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (!createRes.ok) {
        throw new Error(
          "Instagram (container): " +
            redactProviderSecrets((await createRes.text()).slice(0, 300), creds)
        );
      }
      const { id: cid } = (await createRes.json()) as { id: string };
      let ready = false;
      for (let i = 0; i < 60; i++) {
        const stRes = await fetch(
          `${GRAPH_API}/${cid}?${new URLSearchParams({
            fields: "status_code",
            access_token: tok,
          })}`,
          { redirect: "error", signal: AbortSignal.timeout(30_000) }
        );
        const st = (await stRes.json()) as { status_code?: string };
        if (st.status_code === "FINISHED") {
          ready = true;
          break;
        }
        if (st.status_code === "ERROR") {
          throw new Error(
            "Instagram rejected the video: " + redactProviderSecrets(JSON.stringify(st), creds)
          );
        }
        await sleep(5000);
      }
      if (!ready) {
        throw new Error("Instagram: timed out processing video");
      }
      const pubRes = await fetch(`${GRAPH_API}/${uid}/media_publish`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ creation_id: cid, access_token: tok }),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (!pubRes.ok) {
        throw new Error(
          "Instagram (publish): " + redactProviderSecrets((await pubRes.text()).slice(0, 300), creds)
        );
      }
      const { id: mid } = (await pubRes.json()) as { id: string };
      const linkRes = await fetch(
        `${GRAPH_API}/${mid}?${new URLSearchParams({
          fields: "permalink",
          access_token: tok,
        })}`,
        { redirect: "error", signal: AbortSignal.timeout(30_000) }
      );
      const link = (await linkRes.json()) as { permalink?: string };
      results.push({ id: mid, url: link.permalink || "" });
    }
    return results[0];
  },
};

const tiktokFields: ProviderField[] = [
  { key: "client_key", label: "Client key", secret: false, help: "" },
  { key: "client_secret", label: "Client secret", secret: true, help: "" },
  {
    key: "refresh_token",
    label: "Refresh token",
    secret: true,
    help: "escopos video.publish e video.upload",
  },
];

const TikTokProvider: Provider = {
  id: "tiktok",
  name: "TikTok (API oficial)",
  kind: "internal",
  networks: ["tiktok"],
  fields: tiktokFields,
  notes:
    "Until the app passes the TikTok audit, posts are private (SELF_ONLY). To publish publicly before then, use an external provider.",
  validateCredentials: (creds) => defaultValidate(tiktokFields, creds),
  async publish(videoPath, title, description, creds) {
    const app = resolveSocialAppConfig("tiktok");
    const clientKey = app?.client_id || creds.client_key || "";
    const clientSecret = app?.client_secret || creds.client_secret || "";
    if (!clientKey || !clientSecret) {
      throw new Error("TikTok app is not configured on the server");
    }
    if (!creds.refresh_token) {
      throw new Error("TikTok account authorization is missing a refresh token");
    }
    const tokenRes = await fetch(`${TIKTOK_API}/oauth/token/`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_key: clientKey,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: creds.refresh_token,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const tokenData = (await tokenRes.json()) as { access_token?: string };
    if (!tokenData.access_token) {
      throw new Error(
        "TikTok: failed to refresh token: " +
          redactProviderSecrets(JSON.stringify(tokenData).slice(0, 200), creds, [clientSecret])
      );
    }
    const tok = tokenData.access_token;
    const buf = fs.readFileSync(videoPath);
    const size = buf.length;
    const chunk = size <= 64 * 1024 * 1024 ? size : 32 * 1024 * 1024;
    const total = Math.max(1, Math.ceil(size / chunk));

    const initRes = await fetch(`${TIKTOK_API}/post/publish/video/init/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({
        post_info: {
          title: `${title} ${description}`.trim().slice(0, 2200),
          privacy_level: creds.privacy || "SELF_ONLY",
          disable_duet: false,
          disable_comment: false,
          disable_stitch: false,
        },
        source_info: {
          source: "FILE_UPLOAD",
          video_size: size,
          chunk_size: chunk,
          total_chunk_count: total,
        },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const initData = (await initRes.json()) as {
      error?: { code?: string };
      data?: { publish_id: string; upload_url: string };
    };
    if (initData.error?.code && initData.error.code !== "ok") {
      throw new Error(
        "TikTok (init): " + redactProviderSecrets(JSON.stringify(initData).slice(0, 300), creds, [clientSecret, tok])
      );
    }
    const pid = initData.data!.publish_id;
    const upUrl = initData.data!.upload_url;
    assertSafeProviderUploadUrl(upUrl);
    for (let i = 0; i < total; i++) {
      const part = buf.subarray(i * chunk, (i + 1) * chunk);
      const start = i * chunk;
      const end = start + part.length - 1;
      const upRes = await fetch(upUrl, {
        method: "PUT",
        headers: {
          "Content-Type": "video/mp4",
          "Content-Length": String(part.length),
          "Content-Range": `bytes ${start}-${end}/${size}`,
        },
        body: part,
        redirect: "error",
        signal: AbortSignal.timeout(120_000),
      });
      if (![200, 201, 206].includes(upRes.status)) {
        throw new Error(
          "TikTok (upload): " +
            redactProviderSecrets((await upRes.text()).slice(0, 300), creds, [clientSecret, tok])
        );
      }
    }
    for (let i = 0; i < 40; i++) {
      const stRes = await fetch(`${TIKTOK_API}/post/publish/status/fetch/`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ publish_id: pid }),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      const st = (await stRes.json()) as {
        data?: { status?: string; fail_reason?: string };
      };
      if (st.data?.status === "PUBLISH_COMPLETE") {
        return { id: pid, url: "" };
      }
      if (st.data?.status === "FAILED") {
        throw new Error("TikTok rejected: " + String(st.data.fail_reason));
      }
      await sleep(5000);
    }
    return { id: pid, url: "", note: "enviado; TikTok ainda processando" };
  },
};

const postizFields: ProviderField[] = [
  {
    key: "base_url",
    label: "API URL",
    secret: false,
    help: "ex.: https://postiz.example.com/api/public/v1",
  },
  { key: "api_key", label: "API key", secret: true, help: "" },
];

async function syncPostizIntegrations(
  rawBaseUrl: string,
  rawApiKey: string
): Promise<{ baseUrl: string; channels: PublishingChannel[] }> {
  const apiKey = rawApiKey.trim();
  if (!apiKey) throw new Error("enter the Postiz API key");
  const clean = rawBaseUrl.trim().replace(/\/+$/, "");
  assertSafeExternalUrl(clean);

  const candidates = clean.endsWith("/api/public/v1")
    ? [clean]
    : [clean, `${clean}/api/public/v1`];

  let lastErr = "could not connect to Postiz";
  for (const base of candidates) {
    assertSafeExternalUrl(base);
    const res = await fetch(`${base}/integrations`, {
      method: "GET",
      headers: { Authorization: apiKey },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404 && candidates.length > 1 && base === clean) {
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error("Invalid Postiz API key or missing permission");
    }
    if (!res.ok) {
      lastErr = `Postiz (${res.status}): ${redactProviderSecrets((await res.text()).slice(0, 200), { api_key: apiKey })}`;
      throw new Error(lastErr);
    }
    const raw = (await res.json()) as unknown;
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object" && Array.isArray((raw as { integrations?: unknown[] }).integrations)
        ? (raw as { integrations: unknown[] }).integrations
        : [];

    const channels: PublishingChannel[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (rec.disabled === true) continue;
      const id = String(rec.id || "").trim();
      const identifier = String(rec.identifier || "youtube").trim().toLowerCase();
      const name = String(rec.name || rec.profile || identifier).trim();
      if (!id) continue;
      channels.push({
        id,
        name,
        identifier,
        profile: typeof rec.profile === "string" ? rec.profile : undefined,
        picture: typeof rec.picture === "string" ? rec.picture : undefined,
      });
    }
    if (channels.length === 0) {
      throw new Error("No connected networks found in this Postiz workspace");
    }
    return { baseUrl: base, channels };
  }
  throw new Error(lastErr);
}

const POSTIZ_CONTENT_LIMITS: Record<string, number> = {
  x: 280,
  bluesky: 300,
  threads: 500,
  mastodon: 500,
  tiktok: 2200,
  instagram: 2200,
  "instagram-standalone": 2200,
  linkedin: 3000,
  "linkedin-page": 3000,
  facebook: 5000,
  youtube: 5000,
};

function normalizePostizTitle(title: string, description: string, maxLen: number): string {
  const raw = (title || description || "Cutso").replace(/\s+/g, " ").trim();
  const base = raw.length >= 2 ? raw : "Cutso Short";
  return base.slice(0, maxLen).trim() || "Cutso";
}

function formatPostizContent(identifier: string, title: string, description: string): string {
  const id = identifier.trim().toLowerCase();
  const limit = POSTIZ_CONTENT_LIMITS[id] ?? 2200;
  const full = `${title}\n\n${description}`.trim() || title.trim() || description.trim() || "Cutso";
  if (full.length <= limit) return full;
  if (title.trim() && title.trim().length <= limit) {
    return title.trim();
  }
  return full.slice(0, Math.max(1, limit - 1)).trimEnd() + "…";
}

export function buildPostizSettings(
  identifier: string,
  title: string,
  description = ""
): Record<string, unknown> {
  const id = (identifier || "instagram").trim().toLowerCase();
  switch (id) {
    case "youtube":
      return {
        __type: "youtube",
        title: normalizePostizTitle(title, description, 100),
        type: "public",
        selfDeclaredMadeForKids: "no",
      };
    case "instagram":
    case "instagram-standalone":
      return {
        __type: id,
        post_type: "post",
        is_trial_reel: false,
        collaborators: [],
      };
    case "facebook":
      return {
        __type: "facebook",
        post_type: "post",
        title: normalizePostizTitle(title, description, 255),
      };
    case "tiktok":
      return {
        __type: "tiktok",
        title: normalizePostizTitle(title, description, 90),
        privacy_level: "PUBLIC_TO_EVERYONE",
        duet: true,
        stitch: true,
        comment: true,
        autoAddMusic: "no",
        brand_content_toggle: false,
        brand_organic_toggle: false,
        content_posting_method: "DIRECT_POST",
      };
    case "x":
      return {
        __type: "x",
        who_can_reply_post: "everyone",
        made_with_ai: false,
        paid_partnership: false,
      };
    case "threads":
      return {
        __type: "threads",
        made_with_ai: false,
      };
    case "linkedin":
    case "linkedin-page":
      return {
        __type: id,
        post_as_images_carousel: false,
      };
    default:
      return { __type: id };
  }
}

const PostizProvider: Provider = {
  id: "postiz",
  name: "Postiz",
  kind: "external",
  networks: [
    "facebook",
    "instagram",
    "youtube",
    "tiktok",
    "x",
    "linkedin",
    "threads",
  ],
  fields: postizFields,
  notes: "Connect Postiz once with its URL and API key to sync all your networks.",
  validateCredentials(creds) {
    defaultValidate(postizFields, creds);
    assertSafeExternalUrl(String(creds.base_url || ""));
  },
  async syncChannels(creds) {
    const synced = await syncPostizIntegrations(String(creds.base_url || ""), String(creds.api_key || ""));
    creds.base_url = synced.baseUrl;
    return synced.channels;
  },
  async publish(videoPath, title, description, creds, network, _publicUrl, targetChannels) {
    const base = creds.base_url.replace(/\/+$/, "");
    assertSafeExternalUrl(base);
    const key = creds.api_key;
    const targets =
      targetChannels && targetChannels.length > 0
        ? targetChannels
        : creds.integration_id
          ? [{ id: creds.integration_id, identifier: network || "youtube" }]
          : [];
    if (targets.length === 0) {
      throw new Error("no Postiz channel selected to publish");
    }

    const buf = fs.readFileSync(videoPath);
    const fd = new FormData();
    fd.append(
      "file",
      new Blob([buf], { type: "video/mp4" }),
      path.basename(videoPath)
    );
    const upRes = await fetch(`${base}/upload`, {
      method: "POST",
      headers: { Authorization: key },
      body: fd,
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
    });
    if (!upRes.ok) {
      throw new Error(
        "Postiz (upload): " + redactProviderSecrets((await upRes.text()).slice(0, 600), creds)
      );
    }
    const media = (await upRes.json()) as { id?: string; path?: string };
    if (!media?.id || !media?.path) {
      throw new Error("Postiz (upload): response missing media id/path");
    }
    const postRes = await fetch(`${base}/posts`, {
      method: "POST",
      headers: {
        Authorization: key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "now",
        shortLink: false,
        date: new Date().toISOString(),
        tags: [],
        posts: targets.map((ch) => {
          const id = (ch.identifier || network || "instagram").trim().toLowerCase();
          return {
            integration: { id: ch.id },
            value: [
              {
                content: formatPostizContent(id, title, description),
                image: [{ id: media.id, path: media.path }],
              },
            ],
            settings: buildPostizSettings(id, title, description),
          };
        }),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!postRes.ok) {
      throw new Error(
        "Postiz (post): " + redactProviderSecrets((await postRes.text()).slice(0, 600), creds)
      );
    }
    const bodyText = await postRes.text();
    let parsedId = bodyText.slice(0, 80);
    try {
      const parsed = JSON.parse(bodyText) as
        | Array<{ postId?: string; id?: string }>
        | { postId?: string; id?: string };
      const first = Array.isArray(parsed) ? parsed[0] : parsed;
      if (first?.postId || first?.id) {
        parsedId = String(first.postId || first.id);
      }
    } catch {
      // keep the text fallback
    }
    return {
      id: parsedId,
      url: "",
      note: `Postiz (${targets.map((t) => t.identifier).join(", ")})`,
    };
  },
};

const webhookFields: ProviderField[] = [
  { key: "url", label: "Webhook URL", secret: false, help: "" },
  {
    key: "secret",
    label: "Secret (optional, sent in the X-Cutso-Secret header)",
    secret: true,
    help: "",
  },
];

const WebhookProvider: Provider = {
  id: "webhook",
  name: "Webhook (externo)",
  kind: "external",
  networks: ["qualquer"],
  fields: webhookFields,
  notes:
    "Sends a multipart POST with the 'video' field and text fields title, description and network.",
  validateCredentials(creds) {
    const url = String(creds.url ?? "").trim();
    if (!url) {
      throw new Error("enter the webhook URL");
    }
    assertSafeExternalUrl(url);
  },
  async publish(videoPath, title, description, creds, network) {
    const targetUrl = String(creds.url ?? "").trim();
    assertSafeExternalUrl(targetUrl);
    const buf = fs.readFileSync(videoPath);
    const fd = new FormData();
    fd.append("title", title);
    fd.append("description", description);
    fd.append("network", network);
    fd.append(
      "video",
      new Blob([buf], { type: "video/mp4" }),
      path.basename(videoPath)
    );
    const headers: Record<string, string> = {};
    if (creds.secret) headers["X-Cutso-Secret"] = creds.secret;
    let res: globalThis.Response;
    try {
      res = await fetch(targetUrl, {
        method: "POST",
        headers,
        body: fd,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "webhook request failed";
      throw new Error(redactProviderSecrets(msg, creds));
    }
    if (res.status >= 300) {
      const txt = redactProviderSecrets((await res.text()).slice(0, 200), creds);
      throw new Error(`Webhook returned ${res.status}: ${txt}`);
    }
    return { id: "", url: "", note: `webhook ${res.status}` };
  },
};

const PROVIDERS: Provider[] = [
  YouTubeProvider,
  FacebookProvider,
  InstagramProvider,
  TikTokProvider,
  PostizProvider,
  ScheduleNChillProvider,
  WebhookProvider,
];

const BY_ID = new Map<string, Provider>(PROVIDERS.map((p) => [p.id, p]));

export function getProvider(id: string): Provider | undefined {
  return BY_ID.get(id);
}

export function resolvePostChannels(account: Account, channelIds: unknown): Pick<Post, "channels" | "network"> | null {
  const provider = getProvider(account.provider);
  if (!provider?.syncChannels) {
    if (account.channels?.length) {
      const requested = Array.isArray(channelIds) ? new Set(channelIds.map(String)) : null;
      const useAll = channelIds === undefined || !requested?.size;
      const matched = useAll ? account.channels : account.channels.filter((channel) => requested?.has(channel.id));
      if (!matched.length || (!useAll && matched.length !== requested?.size)) {
        return null;
      }
      return {
        channels: matched.map(({ id, identifier, name }) => ({ id, identifier, name })),
        network: account.network || matched.map((channel) => channel.identifier).join(", "),
      };
    }
    return { network: account.network || "" };
  }
  if (!account.channels?.length) {
    return provider === PostizProvider ? { network: account.network || "" } : null;
  }

  const requested = Array.isArray(channelIds) ? new Set(channelIds.map(String)) : null;
  const useAll = channelIds === undefined || (provider === PostizProvider && !requested?.size);
  const matched = useAll ? account.channels : account.channels.filter((channel) => requested?.has(channel.id));
  if (!matched.length || (!useAll && provider !== PostizProvider && matched.length !== requested?.size)) {
    return null;
  }

  return {
    channels: matched.map(({ id, identifier, name }) => ({
      id, identifier, name,
      ...(provider === ScheduleNChillProvider && identifier === "tiktok"
        ? { privacy_level: SCHEDULE_N_CHILL_TIKTOK_PRIVACY } : {}),
    })),
    network: matched.map((channel) => channel.identifier).join(", "),
  };
}

export function describeProviders() {
  return PROVIDERS.map((p) => {
    const isInternal = p.kind === "internal";
    return {
      id: p.id,
      name: p.name,
      kind: p.kind,
      networks: p.networks,
      notes: isInternal ? "" : p.notes,
      fields: isInternal ? [] : p.fields,
      syncChannels: isInternal ? false : Boolean(p.syncChannels),
      oauth: isInternal,
      oauth_configured: isInternal ? isSocialProviderConfigured(p.id) : true,
    };
  });
}
