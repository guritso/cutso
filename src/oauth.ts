import crypto from "node:crypto";
import type { Express, Request, Response } from "express";
import { getRequestOrigin } from "./auth.js";
import { renderErrorPage, wantsHtmlError } from "./errorPage.js";
import { createMcpToken, revokeMcpToken } from "./mcp.js";
import { db, newId, now, transaction } from "./store.js";

interface OAuthAuthCode {
  code: string;
  user_id: number;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  scope: string;
  expires_at: number;
}

const oauthCodes = new Map<string, OAuthAuthCode>();

const AUTH_CODE_TTL_SEC = 300;
const ACCESS_TOKEN_TTL_SEC = 60 * 60 * 24 * 30;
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

function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

function isPrivateIpHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (/^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) return true;
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

export function isValidOAuthRedirectUri(rawUri: string): boolean {
  if (!rawUri || rawUri.length > 2000) return false;
  let u: URL;
  try {
    u = new URL(rawUri);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  if (u.protocol === "http:") {
    return isLocalHostname(u.hostname);
  }
  if (u.protocol === "https:") {
    return isLocalHostname(u.hostname) || !isPrivateIpHost(u.hostname);
  }
  return false;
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
  const scope = String(raw.scope || "mcp:tools mcp:resources").trim() || "mcp:tools mcp:resources";
  const resource = String(raw.resource || "").trim();

  if (response_type !== "code") {
    throw new Error("Invalid response_type (expected: code)");
  }
  if (!client_id || client_id.length > 512) {
    throw new Error("Missing or invalid client_id");
  }
  if (!isValidOAuthRedirectUri(redirect_uri)) {
    throw new Error("Invalid or disallowed redirect_uri");
  }

  const registeredClient = db.oauthClients.get(client_id);
  if (registeredClient) {
    if (!registeredClient.redirect_uris.includes(redirect_uri)) {
      throw new Error("redirect_uri does not match registered OAuth client");
    }
    const requiresPkce = registeredClient.token_endpoint_auth_method === "none";
    if (requiresPkce && !code_challenge) {
      throw new Error("PKCE code_challenge is required");
    }
    if (code_challenge && code_challenge_method !== "S256") {
      throw new Error("Only code_challenge_method=S256 is supported");
    }
  } else {
    // Public / manually configured OAuth client (e.g. Claude custom client_id) must use PKCE S256
    if (!code_challenge || code_challenge.length < 43 || code_challenge.length > 128) {
      throw new Error("Missing or invalid PKCE code_challenge");
    }
    if (code_challenge_method !== "S256") {
      throw new Error("Only code_challenge_method=S256 is supported");
    }
  }

  const redirectUrl = new URL(redirect_uri);
  return {
    response_type,
    client_id,
    client_name: registeredClient?.client_name || client_id,
    registered: Boolean(registeredClient),
    redirect_uri,
    redirect_host: redirectUrl.host,
    code_challenge,
    code_challenge_method: code_challenge ? "S256" : "",
    state,
    scope: scope.slice(0, 500),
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
    code_challenge_method: validated.code_challenge_method,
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
  const redirect_uri = String(raw.redirect_uri || "").trim();
  const state = String(raw.state || "");
  if (!isValidOAuthRedirectUri(redirect_uri)) {
    throw new Error("Invalid redirect_uri");
  }
  const target = new URL(redirect_uri);
  target.searchParams.set("error", "access_denied");
  target.searchParams.set("error_description", "The user denied the authorization request");
  if (state) target.searchParams.set("state", state);
  return { redirect_to: target.toString() };
}

function setPublicOAuthCors(res: Response, methods = "GET, POST, OPTIONS"): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", methods);
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Protocol-Version");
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
      setPublicOAuthCors(res, "GET, OPTIONS");
      res.status(204).end();
    });
    app.get(p, (req: Request, res: Response) => {
      setPublicOAuthCors(res, "GET, OPTIONS");
      const origin = getRequestOrigin(req);
      res.json({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp:tools", "mcp:resources", "offline_access"],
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
      setPublicOAuthCors(res, "GET, OPTIONS");
      res.status(204).end();
    });
    app.get(p, (req: Request, res: Response) => {
      setPublicOAuthCors(res, "GET, OPTIONS");
      const origin = getRequestOrigin(req);
      res.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["mcp:tools", "mcp:resources", "offline_access"],
        authorization_response_iss_parameter_supported: true,
      });
    });
  }

  // RFC 7591 Dynamic Client Registration (used by Claude.ai / MCP auto-detect)
  app.options("/register", (_req, res) => {
    setPublicOAuthCors(res, "POST, OPTIONS");
    res.status(204).end();
  });

  app.post("/register", (req: Request, res: Response) => {
    setPublicOAuthCors(res, "POST, OPTIONS");
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const rawUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    const redirectUris = rawUris
      .map((u) => String(u || "").trim())
      .filter((u) => isValidOAuthRedirectUri(u));

    if (redirectUris.length === 0 || redirectUris.length !== rawUris.length) {
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "Provide one or more valid HTTPS or localhost redirect_uris.",
      });
      return;
    }

    const authMethodRaw = String(body.token_endpoint_auth_method || "none").trim();
    const authMethod = ["none", "client_secret_post", "client_secret_basic"].includes(authMethodRaw)
      ? authMethodRaw
      : "none";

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

    db.oauthClients.set(clientId, {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: authMethod,
      client_secret_hash: secretHash,
      created_at: createdAt,
    });

    const scope =
      String(body.scope || "mcp:tools mcp:resources offline_access").trim().slice(0, 500) ||
      "mcp:tools mcp:resources offline_access";

    res.status(201).json({
      client_id: clientId,
      ...(plainSecret ? { client_secret: plainSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: createdAt,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: authMethod,
      scope,
    });
  });

  // OAuth 2.1 Authorization Endpoint: validate and route directly into Cutso's SPA login/consent UI
  app.get("/authorize", (req: Request, res: Response) => {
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
  app.options("/token", (_req, res) => {
    setPublicOAuthCors(res, "POST, OPTIONS");
    res.status(204).end();
  });

  app.post("/token", (req: Request, res: Response) => {
    setPublicOAuthCors(res, "POST, OPTIONS");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");

    const grantType = String(req.body?.grant_type || "").trim();
    const { clientId, clientSecret } = parseClientAuth(req);

    const registeredClient = clientId ? db.oauthClients.get(clientId) : undefined;
    if (registeredClient?.client_secret_hash) {
      if (!clientSecret || !safeEqual(sha256Hex(clientSecret), registeredClient.client_secret_hash)) {
        res.status(401).json({
          error: "invalid_client",
          error_description: "Invalid client credentials.",
        });
        return;
      }
    }

    if (grantType === "authorization_code") {
      const code = String(req.body?.code || "").trim();
      const redirectUri = String(req.body?.redirect_uri || "").trim();
      const codeVerifier = String(req.body?.code_verifier || "").trim();

      const rec = code ? oauthCodes.get(code) : undefined;
      if (rec) oauthCodes.delete(code); // single-use

      if (!rec || rec.expires_at < now() || !db.users.has(rec.user_id)) {
        res.status(400).json({
          error: "invalid_grant",
          error_description: "Authorization code is invalid or expired.",
        });
        return;
      }
      if (rec.client_id !== clientId || rec.redirect_uri !== redirectUri) {
        res.status(400).json({
          error: "invalid_grant",
          error_description: "client_id or redirect_uri mismatch.",
        });
        return;
      }
      if (rec.code_challenge) {
        if (!codeVerifier) {
          res.status(400).json({
            error: "invalid_grant",
            error_description: "Missing code_verifier for PKCE.",
          });
          return;
        }
        const computed = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
        if (!safeEqual(computed, rec.code_challenge)) {
          res.status(400).json({
            error: "invalid_grant",
            error_description: "PKCE code_verifier verification failed.",
          });
          return;
        }
      }

      const { access, refreshPlain } = transaction(() => {
        const tokenLabel = `OAuth: ${rec.client_name}`.slice(0, 60);
        const access = createMcpToken(rec.user_id, tokenLabel);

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

      res.json({
        access_token: access.token,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: refreshPlain,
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
      if (!matched || matched.expires_at < now()) {
        if (matched) {
          db.oauthRefreshTokens.delete(matched.id);
        }
        res.status(400).json({ error: "invalid_grant", error_description: "Invalid or expired refresh_token." });
        return;
      }
      if (clientId && matched.client_id !== clientId) {
        res.status(400).json({ error: "invalid_grant", error_description: "client_id mismatch." });
        return;
      }
      if (!db.mcpTokens.has(matched.mcp_token_id)) {
        db.oauthRefreshTokens.delete(matched.id);
        res.status(400).json({ error: "invalid_grant", error_description: "Token was revoked by user." });
        return;
      }

      const { access, newRefreshPlain } = transaction(() => {
        // Rotate old access & refresh tokens cleanly
        revokeMcpToken(matched.user_id, matched.mcp_token_id);
        const access = createMcpToken(matched.user_id, `OAuth: ${matched.client_name}`.slice(0, 60));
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

      res.json({
        access_token: access.token,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: newRefreshPlain,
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
