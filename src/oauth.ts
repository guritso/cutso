import crypto from "node:crypto";
import type { Express, Request, Response } from "express";
import { getRequestOrigin } from "./auth.js";
import { HAS_EXPLICIT_PUBLIC_URL, PUBLIC_URL } from "./config.js";
import {
  DEFAULT_OAUTH_SCOPE, getOAuthRegistrationPolicy, isOAuthRedirectAllowed, OFFLINE_SCOPE, oauthOfflineAccessEnabled,
} from "./oauthPolicy.js";
import { renderErrorPage, wantsHtmlError } from "./errorPage.js";
import { createMcpToken, revokeMcpToken } from "./mcp.js";
import { db, newId, now, pruneExpiredOAuthClients, transaction } from "./store.js";

interface OAuthAuthCode {
  code: string;
  user_id: number;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  expires_at: number;
}

const oauthCodes = new Map<string, OAuthAuthCode>();

const REGISTRATION_TTL_SEC = 24 * 60 * 60;
const REGISTRATION_WINDOW_SEC = 60;
const REGISTRATION_ATTEMPT_LIMIT = 60;
let automaticRegistrationAttempts: number[] = [];

function getOAuthClient(clientId: string) {
  const client = db.oauthClients.get(clientId);
  return client?.registration_expires_at !== undefined && client.registration_expires_at <= now() ? undefined : client;
}

const AUTH_CODE_TTL_SEC = 300;
const ACCESS_TOKEN_TTL_SEC = 60 * 60;
const REFRESH_TOKEN_TTL_SEC = 60 * 60 * 24 * 90;

function sha256Hex(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

function configuredRegistrationToken(): string {
  const token = process.env.CUTSO_OAUTH_REGISTRATION_TOKEN?.trim() ?? "";
  return token.length >= 32 ? token : "";
}

function validateScope(raw: unknown, allowed: string): string {
  if (raw != null && typeof raw !== "string") throw new Error("Invalid or unapproved OAuth scope.");
  const allowedScopes = allowed.split(" ");
  const requested = raw?.trim() ? raw.trim().split(/ +/) : allowedScopes.filter((scope) => scope !== OFFLINE_SCOPE);
  const scopes = new Set(requested);
  if ([...scopes].some((scope) => !allowedScopes.includes(scope)) ||
      !requested.some((scope) => scope === "mcp:tools" || scope === "mcp:resources")) {
    throw new Error("Invalid or unapproved OAuth scope.");
  }
  return [...scopes].join(" ");
}

function supportsOfflineAccess(scope: string): boolean {
  return oauthOfflineAccessEnabled() && scope.split(" ").includes(OFFLINE_SCOPE);
}

export interface ValidatedAuthorizeRequest {
  response_type: string;
  client_id: string;
  client_name: string;
  registered: boolean;
  redirect_uri: string;
  redirect_host: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string;
  scope: string;
  resource: string;
}

export function validateAuthorizeRequest(
  raw: Record<string, unknown>
): ValidatedAuthorizeRequest {
  const response_type = String(raw.response_type || "").trim();
  const client_id = String(raw.client_id || "").trim();
  const redirect_uri = String(raw.redirect_uri || "").trim();
  const code_challenge = String(raw.code_challenge || "").trim();
  const code_challenge_method = String(raw.code_challenge_method || "").trim();
  const state = String(raw.state || "");
  const resource = String(raw.resource || "").trim();

  if (response_type !== "code") {
    throw new Error("Invalid response_type (expected: code)");
  }
  if (!client_id || client_id.length > 512) {
    throw new Error("Missing or invalid client_id");
  }
  const client = getOAuthClient(client_id);
  if (!client) throw new Error("OAuth client is not registered");
  if (!client.redirect_uris.includes(redirect_uri) ||
      !isOAuthRedirectAllowed(redirect_uri, Boolean(client.automatic_registration), getOAuthRegistrationPolicy())) {
    throw new Error("Invalid or unapproved OAuth redirect URI.");
  }
  if (!PKCE_CHALLENGE.test(code_challenge) || code_challenge_method !== "S256") {
    throw new Error("A valid S256 PKCE code_challenge is required.");
  }
  const clientScope = (client.scope ?? DEFAULT_OAUTH_SCOPE).split(" ");
  const allowed = clientScope.filter((scope) => scope !== OFFLINE_SCOPE || oauthOfflineAccessEnabled()).join(" ");
  const scope = validateScope(raw.scope, allowed);

  const redirectUrl = new URL(redirect_uri);
  return {
    response_type,
    client_id,
    client_name: client.client_name,
    registered: true,
    redirect_uri,
    redirect_host: redirectUrl.host,
    code_challenge,
    code_challenge_method: "S256",
    state,
    scope,
    resource: resource.slice(0, 500),
  };
}

function pruneExpiredCodes(): void {
  const ts = now();
  for (const [k, v] of oauthCodes.entries()) {
    if (v.expires_at <= ts) oauthCodes.delete(k);
  }
  if (oauthCodes.size > 500) {
    const oldest = [...oauthCodes.keys()].slice(0, oauthCodes.size - 500);
    for (const k of oldest) oauthCodes.delete(k);
  }
}

export function approveOAuthAuthorization(
  userId: number,
  raw: Record<string, unknown>,
  issuer?: string
): { redirect_to: string } {
  const validated = validateAuthorizeRequest(raw);
  pruneExpiredCodes();

  const code = `cto_${crypto.randomBytes(24).toString("base64url")}`;
  oauthCodes.set(code, {
    code,
    user_id: userId,
    client_id: validated.client_id,
    client_name: validated.client_name,
    redirect_uri: validated.redirect_uri,
    code_challenge: validated.code_challenge,
    scope: validated.scope,
    expires_at: now() + AUTH_CODE_TTL_SEC,
  });

  const target = new URL(validated.redirect_uri);
  target.searchParams.set("code", code);
  if (validated.state) {
    target.searchParams.set("state", validated.state);
  }
  if (issuer) {
    target.searchParams.set("iss", issuer);
  }
  return { redirect_to: target.toString() };
}

export function denyOAuthAuthorization(raw: Record<string, unknown>): { redirect_to: string } {
  const { redirect_uri, state } = validateAuthorizeRequest(raw);
  const target = new URL(redirect_uri);
  target.searchParams.set("error", "access_denied");
  target.searchParams.set("error_description", "The user denied the authorization request");
  if (state) target.searchParams.set("state", state);
  return { redirect_to: target.toString() };
}

function setPublicOAuthCors(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Protocol-Version");
}

function allowOAuthRequest(req: Request, res: Response): boolean {
  res.vary("Origin");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  const origin = req.headers.origin;
  if (!origin) return true;
  if (origin !== PUBLIC_URL) {
    res.status(403).json({ error: "access_denied" });
    return false;
  }
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  return true;
}

function safeDecodeComponent(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function parseClientAuth(req: Request): { clientId: string; clientSecret: string } {
  let clientId = String(req.body?.client_id || "").trim();
  let clientSecret = String(req.body?.client_secret || "");

  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf-8");
      const sep = decoded.indexOf(":");
      if (sep !== -1) {
        const basicId = safeDecodeComponent(decoded.slice(0, sep));
        const basicSecret = safeDecodeComponent(decoded.slice(sep + 1));
        if (!clientId) clientId = basicId;
        if (!clientSecret) clientSecret = basicSecret;
      }
    } catch {
      // ignore malformed basic header
    }
  }
  return { clientId, clientSecret };
}

export function mountOAuthRoutes(app: Express): void {
  // RFC 9728 Protected Resource Metadata (root and /mcp resource path)
  const protectedResourcePaths = [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ];
  for (const p of protectedResourcePaths) {
    app.options(p, (_req, res) => {
      setPublicOAuthCors(res);
      res.status(204).end();
    });
    app.get(p, (req: Request, res: Response) => {
      setPublicOAuthCors(res);
      const origin = HAS_EXPLICIT_PUBLIC_URL ? PUBLIC_URL : getRequestOrigin(req);
      res.json({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: oauthOfflineAccessEnabled() ? ["mcp:tools", "mcp:resources", OFFLINE_SCOPE] : ["mcp:tools", "mcp:resources"],
      });
    });
  }

  // RFC 8414 Authorization Server Metadata (+ OpenID alias for clients that probe it)
  const authServerPaths = [
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-authorization-server/mcp",
    "/.well-known/openid-configuration",
    "/mcp/.well-known/oauth-authorization-server",
    "/mcp/.well-known/openid-configuration",
  ];
  for (const p of authServerPaths) {
    app.options(p, (_req, res) => {
      setPublicOAuthCors(res);
      res.status(204).end();
    });
    app.get(p, (req: Request, res: Response) => {
      setPublicOAuthCors(res);
      const origin = HAS_EXPLICIT_PUBLIC_URL ? PUBLIC_URL : getRequestOrigin(req);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        ...(configuredRegistrationToken() || getOAuthRegistrationPolicy().mode !== "disabled" ? { registration_endpoint: `${origin}/register` } : {}),
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: oauthOfflineAccessEnabled() ? ["authorization_code", "refresh_token"] : ["authorization_code"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: oauthOfflineAccessEnabled() ? ["mcp:tools", "mcp:resources", OFFLINE_SCOPE] : ["mcp:tools", "mcp:resources"],
        authorization_response_iss_parameter_supported: true,
      });
    });
  }

  // RFC 7591 dynamic client registration.
  app.options(["/register", "/token"], (req, res) => {
    if (allowOAuthRequest(req, res)) res.status(204).end();
  });

  app.post("/register", (req: Request, res: Response) => {
    if (!allowOAuthRequest(req, res)) return;
    const policy = getOAuthRegistrationPolicy();
    const token = configuredRegistrationToken();
    const provided = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] ?? "";
    const automatic = req.headers.authorization === undefined && policy.mode !== "disabled";
    if (!automatic && (!token || !safeEqual(provided, token))) {
      res.setHeader("WWW-Authenticate", "Bearer");
      res.status(401).json({ error: "invalid_token" });
      return;
    }

    if (automatic) {
      const ts = now();
      automaticRegistrationAttempts = automaticRegistrationAttempts.filter((attempt) => attempt > ts - REGISTRATION_WINDOW_SEC);
      if (automaticRegistrationAttempts.length >= REGISTRATION_ATTEMPT_LIMIT) {
        res.setHeader("Retry-After", String(Math.ceil(automaticRegistrationAttempts[0] + REGISTRATION_WINDOW_SEC - ts)));
        res.status(429).json({ error: "slow_down" });
        return;
      }
      automaticRegistrationAttempts.push(ts);
    }

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris as unknown[] : [];
    if (!redirectUris.length || redirectUris.length > 10 ||
        !redirectUris.every((uri): uri is string => typeof uri === "string" && isOAuthRedirectAllowed(uri, automatic, policy))) {
      res.status(400).json({ error: "invalid_redirect_uri", error_description: "Provide an approved OAuth redirect URI." });
      return;
    }

    let scope: string;
    try {
      const requestedRefresh =
        oauthOfflineAccessEnabled() &&
        Array.isArray(body.grant_types) &&
        body.grant_types.includes("refresh_token");
      const allowed = requestedRefresh
        ? `${DEFAULT_OAUTH_SCOPE} ${OFFLINE_SCOPE}`
        : DEFAULT_OAUTH_SCOPE;
      // RFC 7591 clients (including ChatGPT) may omit `scope` when registering with refresh_token.
      const rawScope =
        requestedRefresh && (body.scope == null || (typeof body.scope === "string" && !body.scope.trim()))
          ? allowed
          : body.scope;
      scope = validateScope(rawScope, allowed);
    } catch {
      res.status(400).json({ error: "invalid_client_metadata", error_description: "Invalid or unapproved OAuth scope." });
      return;
    }

    const authMethodRaw = String(body.token_endpoint_auth_method || "none").trim();
    if (!["none", "client_secret_post", "client_secret_basic"].includes(authMethodRaw)) {
      res.status(400).json({ error: "invalid_client_metadata", error_description: "Unsupported token endpoint authentication method." });
      return;
    }
    const authMethod = authMethodRaw;

    const clientId = `cutso_cli_${newId()}`;
    const clientName =
      String(body.client_name || "MCP Client").trim().slice(0, 80) || "MCP Client";
    const createdAt = Math.floor(now());

    let plainSecret: string | undefined;
    let secretHash: string | null = null;
    if (authMethod !== "none") {
      plainSecret = `cts_${crypto.randomBytes(24).toString("hex")}`;
      secretHash = sha256Hex(plainSecret);
    }

    transaction(() => {
      if (automatic) pruneExpiredOAuthClients(now());
      db.oauthClients.set(clientId, {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: redirectUris,
        scope,
        token_endpoint_auth_method: authMethod,
        client_secret_hash: secretHash,
        created_at: createdAt,
        ...(automatic ? { automatic_registration: true, registration_expires_at: now() + REGISTRATION_TTL_SEC } : {}),
      });
    });

    res.status(201).json({
      client_id: clientId,
      ...(plainSecret ? { client_secret: plainSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: createdAt,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: supportsOfflineAccess(scope) ? ["authorization_code", "refresh_token"] : ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: authMethod,
      scope,
    });
  });

  // OAuth 2.1 Authorization Endpoint: validate and route directly into Cutso's SPA login/consent UI
  app.get("/authorize", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const q = req.query as Record<string, unknown>;
      const validated = validateAuthorizeRequest(q);
      const nextParams = new URLSearchParams({
        response_type: validated.response_type,
        client_id: validated.client_id,
        redirect_uri: validated.redirect_uri,
      });
      if (validated.code_challenge) {
        nextParams.set("code_challenge", validated.code_challenge);
        nextParams.set("code_challenge_method", validated.code_challenge_method);
      }
      if (validated.state) nextParams.set("state", validated.state);
      if (validated.scope) nextParams.set("scope", validated.scope);
      if (validated.resource) nextParams.set("resource", validated.resource);

      res.redirect(302, `/#/oauth?${nextParams.toString()}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid OAuth parameters";
      res.status(400).type("html").send(
        renderErrorPage({
          status: 400,
          kind: "oauth",
          title: "Invalid OAuth Authorization",
          message: msg,
          path: req.path,
        })
      );
    }
  });

  // Friendly browser landing / 405 for POST-only OAuth endpoints (/token, /register)
  for (const postOnlyPath of ["/token", "/register"]) {
    app.get(postOnlyPath, (req: Request, res: Response) => {
      res.setHeader("Allow", "POST, OPTIONS");
      if (wantsHtmlError(req)) {
        res.status(405).type("html").send(
          renderErrorPage({
            status: 405,
            kind: "method_not_allowed",
            title: "Endpoint requires POST",
            message:
              "This OAuth endpoint only accepts automated POST requests from MCP clients such as ChatGPT or Claude.",
            path: req.path,
            secondaryHref: "/#/settings",
            secondaryLabel: "MCP Settings",
          })
        );
        return;
      }
      res.status(405).json({
        error: "method_not_allowed",
        error_description: "Use POST for this OAuth endpoint.",
      });
    });
  }

  // OAuth 2.1 Token Endpoint
  app.post("/token", (req: Request, res: Response) => {
    if (!allowOAuthRequest(req, res)) return;

    const grantType = String(req.body?.grant_type || "").trim();
    const { clientId, clientSecret } = parseClientAuth(req);

    const registeredClient = clientId ? getOAuthClient(clientId) : undefined;
    if (!registeredClient ||
        (registeredClient.client_secret_hash && !safeEqual(sha256Hex(clientSecret), registeredClient.client_secret_hash))) {
      res.status(401).json({ error: "invalid_client" });
      return;
    }

    if (grantType === "authorization_code") {
      const code = String(req.body?.code || "").trim();
      const redirectUri = String(req.body?.redirect_uri || "").trim();
      const codeVerifier = typeof req.body?.code_verifier === "string" ? req.body.code_verifier : "";

      const rec = code ? oauthCodes.get(code) : undefined;

      if (!rec || rec.expires_at <= now() || !db.users.has(rec.user_id)) {
        res.status(400).json({
          error: "invalid_grant",
          error_description: "Authorization code is invalid or expired.",
        });
        return;
      }
      if (rec.client_id !== clientId || rec.redirect_uri !== redirectUri || !registeredClient.redirect_uris.includes(redirectUri)) {
        res.status(400).json({
          error: "invalid_grant",
          error_description: "client_id or redirect_uri mismatch.",
        });
        return;
      }
      const computed = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
      if (!PKCE_VERIFIER.test(codeVerifier) || !safeEqual(computed, rec.code_challenge)) {
        res.status(400).json({ error: "invalid_grant", error_description: "PKCE code_verifier verification failed." });
        return;
      }

      const issued = transaction(() => {
        // Codes carry a consent decision made under the policy in effect when approved.
        const client = getOAuthClient(clientId);
        if (!client) return null;
        if (client.registration_expires_at !== undefined) {
          delete client.registration_expires_at;
          db.oauthClients.update(client);
        }
        const tokenLabel = `OAuth: ${rec.client_name}`.slice(0, 60);
        const access = createMcpToken(rec.user_id, tokenLabel, {
          clientId, scope: rec.scope, expiresAt: now() + ACCESS_TOKEN_TTL_SEC,
        });
        if (!supportsOfflineAccess(rec.scope)) return { access };

        const refreshPlain = `ctr_${crypto.randomBytes(24).toString("base64url")}`;
        const refreshId = newId();
        const ts = now();
        db.oauthRefreshTokens.set(refreshId, {
          id: refreshId,
          token_hash: sha256Hex(refreshPlain),
          user_id: rec.user_id,
          client_id: rec.client_id,
          client_name: rec.client_name,
          mcp_token_id: access.id,
          scope: rec.scope,
          created_at: ts,
          expires_at: ts + REFRESH_TOKEN_TTL_SEC,
        });
        return { access, refreshPlain };
      });

      if (!issued) {
        res.status(401).json({ error: "invalid_client" });
        return;
      }
      const { access, refreshPlain } = issued;
      oauthCodes.delete(code);
      res.json({
        access_token: access.token,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SEC,
        ...(refreshPlain ? { refresh_token: refreshPlain } : {}),
        scope: rec.scope,
      });
      return;
    }

    if (grantType === "refresh_token") {
      const rawRefresh = String(req.body?.refresh_token || "").trim();
      if (!rawRefresh) {
        res.status(400).json({ error: "invalid_request", error_description: "Missing refresh_token." });
        return;
      }
      const hash = sha256Hex(rawRefresh);
      const matched = db.oauthRefreshTokens.where("token_hash", hash)[0];
      if (!matched || matched.expires_at <= now()) {
        if (matched) {
          db.oauthRefreshTokens.delete(matched.id);
        }
        res.status(400).json({ error: "invalid_grant", error_description: "Invalid or expired refresh_token." });
        return;
      }
      if (matched.client_id !== clientId || !supportsOfflineAccess(matched.scope) ||
          !supportsOfflineAccess(registeredClient.scope ?? "")) {
        res.status(400).json({ error: "invalid_grant", error_description: "Refresh token is invalid for this client." });
        return;
      }
      const previousAccess = db.mcpTokens.get(matched.mcp_token_id);
      if (!previousAccess || previousAccess.oauth_client_id !== clientId) {
        db.oauthRefreshTokens.delete(matched.id);
        res.status(400).json({ error: "invalid_grant", error_description: "Token was revoked by user." });
        return;
      }

      const rotated = transaction(() => {
        if (!db.oauthRefreshTokens.has(matched.id) || !revokeMcpToken(matched.user_id, matched.mcp_token_id)) {
          return null;
        }
        const access = createMcpToken(matched.user_id, `OAuth: ${matched.client_name}`, {
          clientId, scope: matched.scope, expiresAt: now() + ACCESS_TOKEN_TTL_SEC,
        });
        const newRefreshPlain = `ctr_${crypto.randomBytes(24).toString("base64url")}`;
        const newRefreshId = newId();
        const ts = now();
        db.oauthRefreshTokens.set(newRefreshId, {
          id: newRefreshId,
          token_hash: sha256Hex(newRefreshPlain),
          user_id: matched.user_id,
          client_id: matched.client_id,
          client_name: matched.client_name,
          mcp_token_id: access.id,
          scope: matched.scope,
          created_at: ts,
          expires_at: ts + REFRESH_TOKEN_TTL_SEC,
        });
        return { access, newRefreshPlain };
      });

      if (!rotated) {
        res.status(400).json({ error: "invalid_grant", error_description: "Invalid or expired refresh_token." });
        return;
      }
      res.json({
        access_token: rotated.access.token,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: rotated.newRefreshPlain,
        scope: matched.scope,
      });
      return;
    }

    res.status(400).json({
      error: "unsupported_grant_type",
      error_description: "Supported grant types: authorization_code, refresh_token.",
    });
  });
}
