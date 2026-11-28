import { isPrivateOrLocalHost } from "./net.js";

export const DEFAULT_OAUTH_SCOPE = "mcp:tools mcp:resources";
export const OFFLINE_SCOPE = "offline_access";

export function oauthOfflineAccessEnabled(): boolean {
  return process.env.CUTSO_OAUTH_ALLOW_OFFLINE_ACCESS === "1";
}

export function isTrustedOAuthRedirectUri(rawUri: string): boolean {
  if (!rawUri || rawUri.length > 2000 || rawUri.includes("#")) return false;
  if (!(process.env.CUTSO_OAUTH_REDIRECT_URIS ?? "").split(",").some((uri) => uri.trim() === rawUri)) {
    return false;
  }
  try {
    const url = new URL(rawUri);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return !url.username && !url.password &&
      (local ? ["http:", "https:"].includes(url.protocol) : url.protocol === "https:" && !isPrivateOrLocalHost(url.hostname));
  } catch {
    return false;
  }
}

export function isTrustedOAuthClient(client: { redirect_uris: string[] } | undefined): boolean {
  return Boolean(client?.redirect_uris.length && client.redirect_uris.every(isTrustedOAuthRedirectUri));
}
