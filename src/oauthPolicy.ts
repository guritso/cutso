import { isPrivateOrLocalHost } from "./net.js";
import { db, transaction, type OAuthRegistrationPolicy } from "./store.js";

export const DEFAULT_OAUTH_SCOPE = "mcp:tools mcp:resources";
export const OFFLINE_SCOPE = "offline_access";

export function oauthOfflineAccessEnabled(): boolean {
  return process.env.CUTSO_OAUTH_ALLOW_OFFLINE_ACCESS === "1";
}

function isValidRedirectUri(rawUri: string, publicHttpsOnly: boolean): boolean {
  if (rawUri.length > 2000 || !/^https?:\/\/[^@/?#]+(?:[/?]|$)/i.test(rawUri) || /[\s\\#\x00-\x1f\x7f]/.test(rawUri)) {
    return false;
  }
  try {
    const url = new URL(rawUri);
    if (url.username || url.password) return false;
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (local) return !publicHttpsOnly;
    return url.protocol === "https:" && !isPrivateOrLocalHost(url.hostname);
  } catch {
    return false;
  }
}

export function getOAuthRegistrationPolicy(): OAuthRegistrationPolicy {
  const saved = db.siteSettings.oauth_registration;
  if (saved) return saved;

  const configured = (process.env.CUTSO_OAUTH_REDIRECT_URIS ?? "").split(",").map((uri) => uri.trim());
  return { mode: "disabled", redirect_uris: [...new Set(configured.filter((uri) => isValidRedirectUri(uri, false)))] };
}

export function saveOAuthRegistrationPolicy(mode: unknown, redirectUris: unknown): OAuthRegistrationPolicy | null {
  if ((mode !== "disabled" && mode !== "allowlist" && mode !== "public_https") ||
      !Array.isArray(redirectUris) ||
      !redirectUris.every((uri): uri is string => typeof uri === "string" && isValidRedirectUri(uri, false))) {
    return null;
  }

  const policy: OAuthRegistrationPolicy = { mode, redirect_uris: [...new Set(redirectUris)] };
  transaction(() => db.settings.set(1, { ...db.siteSettings, oauth_registration: policy }));
  return policy;
}

export function isOAuthRedirectAllowed(rawUri: string, automatic: boolean, policy: OAuthRegistrationPolicy): boolean {
  if (automatic && policy.mode === "disabled") return false;
  if (automatic && policy.mode === "public_https") return isValidRedirectUri(rawUri, true);
  return policy.redirect_uris.includes(rawUri) && isValidRedirectUri(rawUri, false);
}
