import crypto from "node:crypto";
import { maskSecret } from "./ai.js";
import { decryptSecret, encryptSecret, parseAccountCredentials, serializeAccountCredentials } from "./secrets.js";
import { db, newId, now, type Account, type PublishingChannel, type SocialOAuthProviderId, type StoredSocialOAuthApp } from "./store.js";

export const SOCIAL_OAUTH_PROVIDERS: SocialOAuthProviderId[] = [
  "youtube",
  "tiktok",
  "instagram",
  "facebook",
];

const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 500;
const GRAPH_API = "https://graph.facebook.com/v21.0";
const TIKTOK_API = "https://open.tiktokapis.com/v2";

interface PendingSocialOAuthState {
  userId: number;
  provider: SocialOAuthProviderId;
  redirectUri: string;
  codeVerifier?: string;
  expiresAt: number;
}

const pendingStates = new Map<string, PendingSocialOAuthState>();

export class SocialOAuthError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface ResolvedSocialAppConfig {
  provider: SocialOAuthProviderId;
  client_id: string;
  client_secret: string;
  source: "panel" | "env";
  updated_at?: number;
}

export interface AdminSocialAppInfo {
  provider: SocialOAuthProviderId;
  configured: boolean;
  source: "panel" | "env" | "none";
  client_id: string;
  client_secret_hint: string;
  updated_at: number | null;
  callback_url: string;
}

export function isSocialOAuthProvider(value: string): value is SocialOAuthProviderId {
  return (SOCIAL_OAUTH_PROVIDERS as string[]).includes(value);
}

function readEnvPair(idKey: string, secretKey: string): { client_id: string; client_secret: string } | null {
  const client_id = String(process.env[idKey] || "").trim();
  const client_secret = String(process.env[secretKey] || "").trim();
  return client_id && client_secret ? { client_id, client_secret } : null;
}

function resolveEnvSocialApp(provider: SocialOAuthProviderId): { client_id: string; client_secret: string } | null {
  switch (provider) {
    case "youtube":
      return readEnvPair("CUTSO_YOUTUBE_CLIENT_ID", "CUTSO_YOUTUBE_CLIENT_SECRET");
    case "tiktok":
      return readEnvPair("CUTSO_TIKTOK_CLIENT_KEY", "CUTSO_TIKTOK_CLIENT_SECRET");
    case "facebook":
      return (
        readEnvPair("CUTSO_FACEBOOK_APP_ID", "CUTSO_FACEBOOK_APP_SECRET") ||
        readEnvPair("CUTSO_META_APP_ID", "CUTSO_META_APP_SECRET")
      );
    case "instagram":
      return (
        readEnvPair("CUTSO_INSTAGRAM_APP_ID", "CUTSO_INSTAGRAM_APP_SECRET") ||
        readEnvPair("CUTSO_META_APP_ID", "CUTSO_META_APP_SECRET")
      );
  }
}

export function resolveSocialAppConfig(provider: SocialOAuthProviderId): ResolvedSocialAppConfig | null {
  let panelApp: StoredSocialOAuthApp | undefined;
  try {
    panelApp = db.siteSettings?.social_oauth_apps?.[provider];
  } catch {
    // Store may not be initialized in standalone unit tests; fall back to env vars or account credentials.
  }
  if (panelApp?.client_id && panelApp?.client_secret) {
    const client_id = panelApp.client_id.trim();
    const client_secret = decryptSecret(panelApp.client_secret, "social-oauth-secret").trim();
    if (client_id && client_secret) {
      return {
        provider,
        client_id,
        client_secret,
        source: "panel",
        updated_at: panelApp.updated_at,
      };
    }
  }
  const envApp = resolveEnvSocialApp(provider);
  if (envApp) {
    return {
      provider,
      client_id: envApp.client_id,
      client_secret: envApp.client_secret,
      source: "env",
    };
  }
  return null;
}

export function isSocialProviderConfigured(provider: string): boolean {
  return isSocialOAuthProvider(provider) && resolveSocialAppConfig(provider) !== null;
}

export function buildSocialCallbackUrl(baseOrigin: string, provider: SocialOAuthProviderId): string {
  const origin = baseOrigin.replace(/\/+$/, "");
  return `${origin}/api/accounts/oauth/${provider}/callback`;
}

export function getAdminSocialAppsInfo(baseOrigin: string): AdminSocialAppInfo[] {
  return SOCIAL_OAUTH_PROVIDERS.map((provider) => {
    const cfg = resolveSocialAppConfig(provider);
    return {
      provider,
      configured: Boolean(cfg),
      source: cfg ? cfg.source : "none",
      client_id: cfg ? cfg.client_id : "",
      client_secret_hint: cfg ? maskSecret(cfg.client_secret) : "",
      updated_at: cfg?.updated_at ?? null,
      callback_url: buildSocialCallbackUrl(baseOrigin, provider),
    };
  });
}

function validateAppField(raw: unknown, maxLen: number, label: string): string {
  if (raw == null) return "";
  if (typeof raw !== "string" || raw.length > maxLen || /[<>\x00-\x1f\x7f]/.test(raw)) {
    throw new SocialOAuthError(400, `Invalid ${label}.`, "invalid_social_app_config");
  }
  return raw.trim();
}

export function saveAdminSocialAppConfig(
  provider: SocialOAuthProviderId,
  input: { client_id?: unknown; client_secret?: unknown },
  baseOrigin: string
): AdminSocialAppInfo {
  const clientId = validateAppField(input.client_id, 512, "Client ID");
  if (!clientId) {
    throw new SocialOAuthError(400, "Enter the OAuth Client ID.", "invalid_social_app_config");
  }

  const rawSecret = validateAppField(input.client_secret, 4096, "Client Secret");
  const existingPanel = db.siteSettings?.social_oauth_apps?.[provider];
  const existingSecret = existingPanel?.client_secret
    ? decryptSecret(existingPanel.client_secret, "social-oauth-secret").trim()
    : "";
  const clientSecret = rawSecret || existingSecret;
  if (!clientSecret) {
    throw new SocialOAuthError(400, "Enter the OAuth Client Secret.", "invalid_social_app_config");
  }

  const currentSettings = db.siteSettings;
  const nextApps: Partial<Record<SocialOAuthProviderId, StoredSocialOAuthApp>> = {
    ...(currentSettings.social_oauth_apps || {}),
    [provider]: {
      client_id: clientId,
      client_secret: encryptSecret(clientSecret, "social-oauth-secret"),
      updated_at: Math.floor(now()),
    },
  };
  db.settings.set(1, { ...currentSettings, social_oauth_apps: nextApps });
  return getAdminSocialAppsInfo(baseOrigin).find((item) => item.provider === provider)!;
}

export function deleteAdminSocialAppConfig(
  provider: SocialOAuthProviderId,
  baseOrigin: string
): AdminSocialAppInfo {
  const currentSettings = db.siteSettings;
  const nextApps = { ...(currentSettings.social_oauth_apps || {}) };
  delete nextApps[provider];
  db.settings.set(1, {
    ...currentSettings,
    social_oauth_apps: Object.keys(nextApps).length ? nextApps : null,
  });
  return getAdminSocialAppsInfo(baseOrigin).find((item) => item.provider === provider)!;
}

function prunePendingStates(currentMs = Date.now()): void {
  for (const [key, entry] of pendingStates) {
    if (entry.expiresAt <= currentMs) pendingStates.delete(key);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldest = pendingStates.keys().next().value;
    if (!oldest) break;
    pendingStates.delete(oldest);
  }
}

export function startSocialOAuth(
  userId: number,
  provider: SocialOAuthProviderId,
  baseOrigin: string
): { url: string; callback_url: string } {
  const app = resolveSocialAppConfig(provider);
  if (!app) {
    throw new SocialOAuthError(
      400,
      "This social network is not configured on the server yet.",
      "social_app_not_configured"
    );
  }

  prunePendingStates();
  const state = crypto.randomBytes(24).toString("base64url");
  const redirectUri = buildSocialCallbackUrl(baseOrigin, provider);
  const codeVerifier = provider === "tiktok" ? crypto.randomBytes(32).toString("base64url") : undefined;

  pendingStates.set(state, {
    userId,
    provider,
    redirectUri,
    codeVerifier,
    expiresAt: Date.now() + PENDING_TTL_MS,
  });

  if (provider === "youtube") {
    const params = new URLSearchParams({
      client_id: app.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state,
    });
    return {
      url: `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
      callback_url: redirectUri,
    };
  }

  if (provider === "tiktok") {
    const challenge = crypto.createHash("sha256").update(codeVerifier!).digest("base64url");
    const params = new URLSearchParams({
      client_key: app.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "user.info.basic,video.publish,video.upload",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    return {
      url: `https://www.tiktok.com/v2/auth/authorize/?${params}`,
      callback_url: redirectUri,
    };
  }

  const scope =
    provider === "facebook"
      ? "pages_show_list,pages_read_engagement,pages_manage_posts"
      : "instagram_basic,instagram_content_publish,pages_show_list,pages_read_engagement";
  const params = new URLSearchParams({
    client_id: app.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    scope,
    state,
  });
  return {
    url: `https://www.facebook.com/v21.0/dialog/oauth?${params}`,
    callback_url: redirectUri,
  };
}

function redactOAuthText(text: string, secrets: string[]): string {
  let out = String(text || "");
  for (const s of secrets) {
    const trimmed = s.trim();
    if (trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out;
}

function upsertConnectedAccount(
  userId: number,
  provider: SocialOAuthProviderId,
  externalKey: string,
  data: {
    label: string;
    network: string;
    credentials: Record<string, string>;
    channels?: PublishingChannel[];
  }
): Account {
  const existing = db.accounts.where("user_id", userId).find((acc) => {
    if (acc.provider !== provider) return false;
    if (!externalKey) return false;
    try {
      const creds = parseAccountCredentials(acc.credentials);
      return creds.oauth_subject === externalKey ||
        creds.channel_id === externalKey ||
        creds.open_id === externalKey ||
        creds.page_id === externalKey ||
        creds.ig_user_id === externalKey;
    } catch {
      return false;
    }
  });

  const encoded = serializeAccountCredentials({
    ...data.credentials,
    ...(externalKey ? { oauth_subject: externalKey } : {}),
  });

  if (existing) {
    existing.label = data.label;
    existing.network = data.network;
    existing.credentials = encoded;
    if (data.channels !== undefined) existing.channels = data.channels;
    else delete existing.channels;
    db.accounts.update(existing);
    return existing;
  }

  const account: Account = {
    id: newId(),
    user_id: userId,
    provider,
    network: data.network,
    label: data.label,
    credentials: encoded,
    ...(data.channels !== undefined ? { channels: data.channels } : {}),
    created_at: now(),
  };
  db.accounts.set(account.id, account);
  return account;
}

async function exchangeYouTubeCode(
  app: ResolvedSocialAppConfig,
  pending: PendingSocialOAuthState,
  code: string
) {
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: app.client_id,
      client_secret: app.client_secret,
      redirect_uri: pending.redirectUri,
      grant_type: "authorization_code",
    }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const tokenText = await tokenRes.text();
  if (!tokenRes.ok) {
    throw new SocialOAuthError(
      400,
      "YouTube authorization failed: " + redactOAuthText(tokenText.slice(0, 200), [app.client_secret])
    );
  }
  const tokenJson = JSON.parse(tokenText) as { access_token?: string; refresh_token?: string };
  if (!tokenJson.refresh_token) {
    throw new SocialOAuthError(
      400,
      "Google did not return a refresh token. Revoke previous access and try connecting again."
    );
  }

  let channelId = "";
  let channelTitle = "";
  if (tokenJson.access_token) {
    try {
      const chRes = await fetch(
        "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
        {
          headers: { Authorization: `Bearer ${tokenJson.access_token}` },
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        }
      );
      if (chRes.ok) {
        const chJson = (await chRes.json()) as {
          items?: Array<{ id?: string; snippet?: { title?: string } }>;
        };
        const first = chJson.items?.[0];
        channelId = String(first?.id || "").trim();
        channelTitle = String(first?.snippet?.title || "").trim();
      }
    } catch {
      // Keep default label if channel metadata fetch fails.
    }
  }

  const label = channelTitle || "YouTube";
  const channels: PublishingChannel[] | undefined = channelId
    ? [{ id: channelId, name: label, identifier: "youtube" }]
    : undefined;

  return upsertConnectedAccount(pending.userId, "youtube", channelId, {
    label,
    network: "youtube",
    credentials: {
      refresh_token: tokenJson.refresh_token,
      ...(channelId ? { channel_id: channelId } : {}),
      ...(channelTitle ? { channel_title: channelTitle } : {}),
    },
    channels,
  });
}

async function exchangeTikTokCode(
  app: ResolvedSocialAppConfig,
  pending: PendingSocialOAuthState,
  code: string
) {
  const params = new URLSearchParams({
    client_key: app.client_id,
    client_secret: app.client_secret,
    code,
    grant_type: "authorization_code",
    redirect_uri: pending.redirectUri,
  });
  if (pending.codeVerifier) {
    params.set("code_verifier", pending.codeVerifier);
  }
  const tokenRes = await fetch(`${TIKTOK_API}/oauth/token/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const tokenText = await tokenRes.text();
  const tokenJson = JSON.parse(tokenText || "{}") as {
    access_token?: string;
    refresh_token?: string;
    open_id?: string;
    error_description?: string;
    message?: string;
  };
  if (!tokenRes.ok || !tokenJson.refresh_token) {
    const detail = tokenJson.error_description || tokenJson.message || tokenText.slice(0, 200);
    throw new SocialOAuthError(
      400,
      "TikTok authorization failed: " + redactOAuthText(detail, [app.client_secret])
    );
  }

  let openId = String(tokenJson.open_id || "").trim();
  let label = "TikTok";
  if (tokenJson.access_token) {
    try {
      const userRes = await fetch(
        `${TIKTOK_API}/user/info/?fields=open_id,display_name,username`,
        {
          headers: { Authorization: `Bearer ${tokenJson.access_token}` },
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        }
      );
      if (userRes.ok) {
        const userJson = (await userRes.json()) as {
          data?: { user?: { open_id?: string; display_name?: string; username?: string } };
        };
        const u = userJson.data?.user;
        if (u?.open_id) openId = String(u.open_id).trim();
        if (u?.username) label = `@${u.username.replace(/^@/, "")}`;
        else if (u?.display_name) label = String(u.display_name).trim();
      }
    } catch {
      // Keep default label if profile fetch fails.
    }
  }

  const channels: PublishingChannel[] | undefined = openId
    ? [{ id: openId, name: label, identifier: "tiktok" }]
    : undefined;

  return upsertConnectedAccount(pending.userId, "tiktok", openId, {
    label,
    network: "tiktok",
    credentials: {
      refresh_token: tokenJson.refresh_token,
      ...(openId ? { open_id: openId } : {}),
    },
    channels,
  });
}

async function exchangeMetaCode(
  provider: "facebook" | "instagram",
  app: ResolvedSocialAppConfig,
  pending: PendingSocialOAuthState,
  code: string
) {
  const tokenRes = await fetch(
    `${GRAPH_API}/oauth/access_token?${new URLSearchParams({
      client_id: app.client_id,
      client_secret: app.client_secret,
      redirect_uri: pending.redirectUri,
      code,
    })}`,
    { redirect: "error", signal: AbortSignal.timeout(30_000) }
  );
  const tokenText = await tokenRes.text();
  if (!tokenRes.ok) {
    throw new SocialOAuthError(
      400,
      "Meta authorization failed: " + redactOAuthText(tokenText.slice(0, 200), [app.client_secret])
    );
  }
  const shortJson = JSON.parse(tokenText) as { access_token?: string };
  if (!shortJson.access_token) {
    throw new SocialOAuthError(400, "Meta did not return an access token.");
  }

  // Upgrade to a long-lived user token before listing Pages / IG accounts.
  let userToken = shortJson.access_token;
  try {
    const longRes = await fetch(
      `${GRAPH_API}/oauth/access_token?${new URLSearchParams({
        grant_type: "fb_exchange_token",
        client_id: app.client_id,
        client_secret: app.client_secret,
        fb_exchange_token: shortJson.access_token,
      })}`,
      { redirect: "error", signal: AbortSignal.timeout(30_000) }
    );
    if (longRes.ok) {
      const longJson = (await longRes.json()) as { access_token?: string };
      if (longJson.access_token) userToken = longJson.access_token;
    }
  } catch {
    // Fall back to short-lived token if long-lived exchange fails.
  }

  const fields =
    provider === "facebook"
      ? "id,name,access_token"
      : "id,name,access_token,instagram_business_account{id,username,name}";
  const pagesRes = await fetch(
    `${GRAPH_API}/me/accounts?${new URLSearchParams({
      fields,
      access_token: userToken,
    })}`,
    { redirect: "error", signal: AbortSignal.timeout(30_000) }
  );
  const pagesText = await pagesRes.text();
  if (!pagesRes.ok) {
    throw new SocialOAuthError(
      400,
      "Could not load Meta Pages: " + redactOAuthText(pagesText.slice(0, 200), [app.client_secret, userToken])
    );
  }
  const pagesJson = JSON.parse(pagesText) as {
    data?: Array<{
      id?: string;
      name?: string;
      access_token?: string;
      instagram_business_account?: { id?: string; username?: string; name?: string };
    }>;
  };
  const pages = (pagesJson.data || []).filter((p) => p.id && p.access_token);

  if (provider === "facebook") {
    if (!pages.length) {
      throw new SocialOAuthError(400, "No Facebook Pages were found for this account.");
    }
    const channels: PublishingChannel[] = pages.map((p) => ({
      id: String(p.id),
      name: String(p.name || p.id),
      identifier: "facebook",
    }));
    const pageTokens = Object.fromEntries(pages.map((p) => [String(p.id), String(p.access_token)]));
    const label = pages.length === 1 ? String(pages[0].name || "Facebook") : `Facebook (${pages.length})`;
    return upsertConnectedAccount(pending.userId, "facebook", String(pages[0].id), {
      label,
      network: "facebook",
      credentials: {
        page_id: String(pages[0].id),
        page_token: String(pages[0].access_token),
        page_tokens: JSON.stringify(pageTokens),
      },
      channels,
    });
  }

  const igEntries = pages
    .filter((p) => p.instagram_business_account?.id)
    .map((p) => {
      const ig = p.instagram_business_account!;
      const id = String(ig.id);
      const name = ig.username
        ? `@${String(ig.username).replace(/^@/, "")}`
        : String(ig.name || p.name || id);
      return { id, name };
    });

  if (!igEntries.length) {
    throw new SocialOAuthError(
      400,
      "No Instagram Business or Creator account linked to your Facebook Pages was found."
    );
  }

  const channels: PublishingChannel[] = igEntries.map((ig) => ({
    id: ig.id,
    name: ig.name,
    identifier: "instagram",
  }));
  const label = igEntries.length === 1 ? igEntries[0].name : `Instagram (${igEntries.length})`;
  return upsertConnectedAccount(pending.userId, "instagram", igEntries[0].id, {
    label,
    network: "instagram",
    credentials: {
      ig_user_id: igEntries[0].id,
      access_token: userToken,
    },
    channels,
  });
}

export async function completeSocialOAuthCallback(
  provider: SocialOAuthProviderId,
  query: Record<string, unknown>
): Promise<{ ok: true; provider: SocialOAuthProviderId; label: string; accountId: string }> {
  const errParam = typeof query.error_description === "string"
    ? query.error_description
    : typeof query.error === "string"
      ? query.error
      : "";
  const stateKey = typeof query.state === "string" ? query.state : "";
  const pending = stateKey ? pendingStates.get(stateKey) : undefined;
  if (stateKey) pendingStates.delete(stateKey);

  if (!pending || pending.provider !== provider || pending.expiresAt <= Date.now()) {
    throw new SocialOAuthError(400, "Invalid or expired OAuth authorization state.");
  }
  if (errParam) {
    throw new SocialOAuthError(400, `Authorization cancelled or failed: ${errParam.slice(0, 200)}`);
  }

  const code = typeof query.code === "string" ? query.code.trim() : "";
  if (!code) {
    throw new SocialOAuthError(400, "Missing OAuth authorization code.");
  }

  const app = resolveSocialAppConfig(provider);
  if (!app) {
    throw new SocialOAuthError(
      400,
      "This social network is not configured on the server yet.",
      "social_app_not_configured"
    );
  }

  let account: Account;
  if (provider === "youtube") {
    account = await exchangeYouTubeCode(app, pending, code);
  } else if (provider === "tiktok") {
    account = await exchangeTikTokCode(app, pending, code);
  } else {
    account = await exchangeMetaCode(provider, app, pending, code);
  }

  return { ok: true, provider, label: account.label, accountId: account.id };
}

function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] || c
  ));
}

export function renderSocialOAuthCallbackHtml(result: {
  ok: boolean;
  provider: string;
  label?: string;
  error?: string;
}): string {
  const title = result.ok ? "Account connected" : "Connection failed";
  const message = result.ok
    ? "Authorization complete. You can close this window."
    : result.error || "Could not complete authorization.";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cutso — ${escapeHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<script src="/theme.js"></script>
<style>
  :root {
    --bg: #0b0b0e;
    --card: #16161d;
    --line: #242430;
    --fg: #f3f3f7;
    --mut: #8f8fa3;
    --acc: #2dd4bf;
    --acc-fg: #041513;
    --bad: #ef4444;
    color-scheme: dark;
  }
  :root[data-theme="light"] {
    --bg: #f6f8f9;
    --card: #ffffff;
    --line: #d5dde0;
    --fg: #0f1a1d;
    --mut: #4b5b60;
    --acc: #0d9488;
    --acc-fg: #ffffff;
    --bad: #b91c1c;
    color-scheme: light;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: var(--bg);
    color: var(--fg);
    font-family: system-ui, -apple-system, sans-serif;
  }
  .oauth-card {
    width: 100%;
    max-width: 440px;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 24px;
  }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 20px; color: var(--mut); line-height: 1.5; }
  .err-text { color: var(--bad); }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 40px;
    padding: 0 16px;
    border-radius: 8px;
    border: 1px solid var(--acc);
    background: var(--acc);
    color: var(--acc-fg);
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
    text-decoration: none;
  }
</style>
</head>
<body
  data-ok="${result.ok ? "1" : "0"}"
  data-provider="${escapeHtml(result.provider)}"
  data-label="${escapeHtml(result.label || "")}"
  data-error="${escapeHtml(result.error || "")}">
  <main class="oauth-card">
    <h1 id="oauthTitle">${escapeHtml(title)}</h1>
    <p id="oauthMsg" class="${result.ok ? "" : "err-text"}">${escapeHtml(message)}</p>
    <button type="button" class="btn" id="oauthCloseBtn">Close window</button>
  </main>
  <script src="/social-oauth-callback.js"></script>
</body>
</html>`;
}
