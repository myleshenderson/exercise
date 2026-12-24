// MCP OAuth (AI-890): this deployment is both the MCP resource server
// (api/mcp.ts) and its own OAuth 2.1 authorization server, per MCP
// authorization spec 2026-07-28 and Claude's connector auth requirements
// (claude.com/docs/connectors/building/authentication):
//
// - RFC 9728 protected resource metadata, RFC 8414 authorization server
//   metadata (issuer = the request's origin)
// - RFC 7591 dynamic client registration for public clients, redirect URIs
//   limited to claude.ai's callback and loopback addresses
// - authorization code + PKCE (S256 only); the authorize page is the SPA's
//   /oauth/authorize, which signs in with the app's own Supabase sign-in and
//   calls describe/approve below
// - opaque access tokens bound to the MCP resource URL, expiring after an hour,
//   and refresh tokens rotated on every use (OAuth 2.1 section 4.3.1)
//
// A grant is an mcp_sessions row (see 20261224120000_mcp_oauth.sql), so
// api/mcp-auth.ts resolves an OAuth access token exactly like a /mcp-login
// bearer token, and /mcp-login lists and revokes OAuth connections.
//
// The leading underscore keeps Vercel from deploying this file as a function;
// api/oauth.ts is the function that routes to it.
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { generateOpaqueToken, mintIndependentRefreshToken, sha256Hex, type MintDeps } from "./mcp-login.js";

export const MCP_PATH = "/api/mcp";
export const ACCESS_TOKEN_TTL_S = 3600;
const CODE_TTL_S = 600;
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME = 200;

type Db = Pick<SupabaseClient, "from">;

export interface OAuthResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

function oauthError(status: number, error: string, description: string, headers?: Record<string, string>): OAuthResult {
  return { status, body: { error, error_description: description }, headers };
}

// ---------------------------------------------------------------------------
// Origins and metadata

type HeaderValue = string | string[] | undefined;

function firstHeader(value: HeaderValue): string | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  return v?.split(",")[0]?.trim() || undefined;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

/**
 * The origin clients reached this deployment at, e.g. `https://exercise.example.com`.
 * Vercel sets x-forwarded-host/-proto itself (a client cannot spoof them past
 * the edge), and routes only the project's own domains here. Plain http is
 * accepted only for loopback hosts (local runs and tests).
 */
export function requestOrigin(headers: Record<string, HeaderValue>): string {
  const host = (firstHeader(headers["x-forwarded-host"]) ?? firstHeader(headers.host) ?? "localhost").toLowerCase();
  const hostname = host.replace(/:\d+$/, "");
  const forwarded = firstHeader(headers["x-forwarded-proto"])?.toLowerCase();
  const proto = isLoopbackHost(hostname) ? (forwarded ?? "http") : "https";
  return `${proto}://${host}`;
}

export function mcpResourceUrl(origin: string): string {
  return `${origin}${MCP_PATH}`;
}

export function protectedResourceMetadataUrl(origin: string): string {
  return `${origin}/.well-known/oauth-protected-resource${MCP_PATH}`;
}

export function protectedResourceMetadata(origin: string): Record<string, unknown> {
  return {
    resource: mcpResourceUrl(origin),
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    resource_name: "Exercise",
  };
}

export function authorizationServerMetadata(origin: string): Record<string, unknown> {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    // Public clients only. client_id_metadata_document_supported is not
    // advertised, so Claude registers through DCR.
    token_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
  };
}

/**
 * The resource indicator in canonical form: lowercase scheme and host, no
 * trailing slash, no fragment. Null when it is not an absolute http(s) URI.
 */
export function canonicalResource(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.hash || value.includes("#")) return null;
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}${url.search}`;
}

// ---------------------------------------------------------------------------
// Redirect URIs

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isLoopbackRedirect(url: URL): boolean {
  return url.protocol === "http:" && isLoopbackHost(url.hostname);
}

/** What dynamic registration accepts: claude.ai's callback exactly, or a loopback http URI. */
export function redirectUriAllowedForRegistration(uri: string): boolean {
  if (uri === CLAUDE_CALLBACK) return true;
  const url = parseUrl(uri);
  return !!url && isLoopbackRedirect(url) && !url.hash && !url.username && !url.password;
}

/**
 * Exact match against the registered URIs, except that a loopback URI matches
 * on any port (RFC 8252 section 7.3: native clients such as Claude Code pick
 * an ephemeral port per session).
 */
export function redirectUriMatches(registered: string[], presented: string): boolean {
  if (registered.includes(presented)) return true;
  const p = parseUrl(presented);
  if (!p || !isLoopbackRedirect(p)) return false;
  return registered.some((r) => {
    const u = parseUrl(r);
    return (
      !!u &&
      isLoopbackRedirect(u) &&
      u.hostname === p.hostname &&
      u.pathname === p.pathname &&
      u.search === p.search
    );
  });
}

function withParams(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

// ---------------------------------------------------------------------------
// Dynamic client registration (RFC 7591)

interface ClientRow {
  client_id: string;
  client_name: string | null;
  redirect_uris: string[];
}

export async function registerClient(body: unknown, db: Db): Promise<OAuthResult> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return oauthError(400, "invalid_client_metadata", "The registration request body must be a JSON object.");
  }
  const meta = body as Record<string, unknown>;
  const uris = meta.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS || !uris.every((u) => typeof u === "string")) {
    return oauthError(400, "invalid_redirect_uri", `redirect_uris must be 1 to ${MAX_REDIRECT_URIS} strings.`);
  }
  const rejected = (uris as string[]).filter((u) => !redirectUriAllowedForRegistration(u));
  if (rejected.length) {
    return oauthError(
      400,
      "invalid_redirect_uri",
      `Only ${CLAUDE_CALLBACK} and loopback http redirect URIs can be registered; rejected: ${rejected.join(", ")}.`,
    );
  }
  const grantTypes = meta.grant_types;
  if (
    grantTypes !== undefined &&
    (!Array.isArray(grantTypes) || !grantTypes.every((g) => g === "authorization_code" || g === "refresh_token"))
  ) {
    return oauthError(400, "invalid_client_metadata", "grant_types may contain only authorization_code and refresh_token.");
  }
  const responseTypes = meta.response_types;
  if (responseTypes !== undefined && (!Array.isArray(responseTypes) || !responseTypes.every((r) => r === "code"))) {
    return oauthError(400, "invalid_client_metadata", "response_types may contain only code.");
  }
  const name = typeof meta.client_name === "string" ? meta.client_name.trim().slice(0, MAX_CLIENT_NAME) || null : null;

  const clientId = `mcp_${generateOpaqueToken()}`;
  const redirectUris = [...new Set(uris as string[])];
  const { error } = await db.from("oauth_clients").insert({ client_id: clientId, client_name: name, redirect_uris: redirectUris });
  if (error) {
    console.error("oauth_clients insert failed", error);
    return oauthError(500, "server_error", "Could not register the client.");
  }

  // token_endpoint_auth_method is always "none": every client is public
  // (RFC 7591 section 3.2.1 lets the server replace a requested value).
  return {
    status: 201,
    headers: NO_STORE,
    body: {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      ...(name ? { client_name: name } : {}),
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
  };
}

async function findClient(db: Db, clientId: string): Promise<ClientRow | null> {
  const { data, error } = await db
    .from("oauth_clients")
    .select("client_id, client_name, redirect_uris")
    .eq("client_id", clientId)
    .maybeSingle();
  if (error) throw error;
  return (data as ClientRow | null) ?? null;
}

// ---------------------------------------------------------------------------
// Authorization request (the SPA's /oauth/authorize calls describe, then approve)

export type AuthorizeParams = Record<string, string | undefined>;

type AuthorizeCheck =
  /** Never redirect: the client or redirect URI could not be verified (OAuth 2.1 section 4.1.2.1). */
  | { kind: "fatal"; error: string; description: string }
  /** Report the error to the client through its verified redirect URI. */
  | { kind: "redirect"; url: string }
  | {
      kind: "ok";
      client: ClientRow;
      redirectUri: string;
      challenge: string;
      resource: string;
      state: string | undefined;
    };

const PKCE_VALUE = /^[A-Za-z0-9\-._~]{43,128}$/;

async function checkAuthorize(params: AuthorizeParams, origin: string, db: Db): Promise<AuthorizeCheck> {
  const clientId = params.client_id;
  if (!clientId) return { kind: "fatal", error: "invalid_request", description: "client_id is missing." };
  const client = await findClient(db, clientId);
  if (!client) return { kind: "fatal", error: "invalid_client", description: "This app is not registered. Start the connection again from the app." };

  let redirectUri = params.redirect_uri;
  if (!redirectUri) {
    if (client.redirect_uris.length !== 1) {
      return { kind: "fatal", error: "invalid_request", description: "redirect_uri is missing." };
    }
    redirectUri = client.redirect_uris[0];
  } else if (!redirectUriMatches(client.redirect_uris, redirectUri)) {
    return { kind: "fatal", error: "invalid_request", description: "redirect_uri is not registered for this app." };
  }

  const state = params.state;
  const fail = (error: string, description: string): AuthorizeCheck => ({
    kind: "redirect",
    url: withParams(redirectUri, { error, error_description: description, state, iss: origin }),
  });

  if (params.response_type !== "code") return fail("unsupported_response_type", "response_type must be code.");
  if (!params.code_challenge) return fail("invalid_request", "code_challenge is required (PKCE).");
  if (params.code_challenge_method !== "S256") return fail("invalid_request", "code_challenge_method must be S256.");
  if (!PKCE_VALUE.test(params.code_challenge)) return fail("invalid_request", "code_challenge is malformed.");

  const expected = mcpResourceUrl(origin);
  let resource = expected;
  if (params.resource !== undefined) {
    const canonical = canonicalResource(params.resource);
    if (canonical !== expected) return fail("invalid_target", `resource must be ${expected}.`);
    resource = canonical;
  }

  return { kind: "ok", client, redirectUri, challenge: params.code_challenge, resource, state };
}

/** What the consent screen shows, or where to send the browser instead. */
export async function describeAuthorization(params: AuthorizeParams, origin: string, db: Db): Promise<OAuthResult> {
  const check = await checkAuthorize(params, origin, db);
  if (check.kind === "fatal") return oauthError(400, check.error, check.description);
  if (check.kind === "redirect") return { status: 200, body: { redirect: check.url } };
  const host = new URL(check.redirectUri).host;
  return {
    status: 200,
    body: {
      client_name: check.client.client_name ?? "An MCP client",
      redirect_host: host,
      loopback: isLoopbackRedirect(new URL(check.redirectUri)),
      deny_redirect: withParams(check.redirectUri, {
        error: "access_denied",
        error_description: "The user denied access.",
        state: check.state,
        iss: origin,
      }),
    },
  };
}

/**
 * The signed-in user allowed the client: issue an authorization code. The
 * grant's Supabase session is minted only when the code is redeemed (see
 * tokenRequest), so an abandoned or failed exchange leaves no live session.
 */
export async function approveAuthorization(
  input: { accessToken: string; params: AuthorizeParams },
  origin: string,
  client: Pick<SupabaseClient, "auth" | "from">,
): Promise<OAuthResult> {
  if (!input.accessToken) return oauthError(401, "login_required", "Sign in first.");
  const check = await checkAuthorize(input.params, origin, client);
  if (check.kind === "fatal") return oauthError(400, check.error, check.description);
  if (check.kind === "redirect") return { status: 200, body: { redirect: check.url } };

  const { data, error: userError } = await client.auth.getUser(input.accessToken);
  if (userError || !data.user?.email) return oauthError(401, "login_required", "Your session has expired. Sign in again.");

  // Opportunistic cleanup; a failure here never blocks the grant.
  await client.from("oauth_codes").delete().lt("expires_at", new Date().toISOString());

  const code = generateOpaqueToken();
  const { error: insertError } = await client.from("oauth_codes").insert({
    code: sha256Hex(code),
    client_id: check.client.client_id,
    user_id: data.user.id,
    redirect_uri: check.redirectUri,
    code_challenge: check.challenge,
    resource: check.resource,
    expires_at: new Date(Date.now() + CODE_TTL_S * 1000).toISOString(),
  });
  if (insertError) {
    console.error("oauth_codes insert failed", insertError);
    return oauthError(500, "server_error", "Could not create the connection. Please try again.");
  }

  return { status: 200, body: { redirect: withParams(check.redirectUri, { code, state: check.state, iss: origin }) } };
}

// ---------------------------------------------------------------------------
// Token endpoint

interface CodeRow {
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  expires_at: string;
}

function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function issueTokens(): { access: string; refresh: string; expiresAt: string } {
  return {
    access: generateOpaqueToken(),
    refresh: generateOpaqueToken(),
    expiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_S * 1000).toISOString(),
  };
}

function tokenResponse(t: { access: string; refresh: string }): OAuthResult {
  return {
    status: 200,
    headers: NO_STORE,
    body: { access_token: t.access, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_S, refresh_token: t.refresh },
  };
}

const invalidGrant = (description: string) => oauthError(400, "invalid_grant", description, NO_STORE);

/**
 * deps.client is the service-role client for every table write; deps.authClient
 * only redeems the magic link that mints the grant's Supabase session (see
 * MintDeps in mcp-login.ts for why the two must be separate instances).
 */
export async function tokenRequest(form: Record<string, string | undefined>, deps: MintDeps): Promise<OAuthResult> {
  const db = deps.client;
  const clientId = form.client_id;
  if (form.grant_type === "authorization_code") {
    const { code, code_verifier: verifier } = form;
    if (!code || !verifier || !clientId) {
      return oauthError(400, "invalid_request", "code, code_verifier and client_id are required.", NO_STORE);
    }
    // Deleting is the redemption: a second use of the same code finds nothing.
    const { data, error } = await db
      .from("oauth_codes")
      .delete()
      .eq("code", sha256Hex(code))
      .select("client_id, user_id, redirect_uri, code_challenge, resource, expires_at");
    if (error) {
      console.error("oauth_codes redeem failed", error);
      return oauthError(500, "server_error", "Could not redeem the code.", NO_STORE);
    }
    const row = ((data as CodeRow[] | null) ?? [])[0];
    if (!row) return invalidGrant("The authorization code is invalid or was already used.");
    if (Date.parse(row.expires_at) <= Date.now()) return invalidGrant("The authorization code has expired.");
    if (row.client_id !== clientId) return invalidGrant("The authorization code was issued to another client.");
    if (form.redirect_uri !== undefined && form.redirect_uri !== row.redirect_uri) {
      return invalidGrant("redirect_uri does not match the authorization request.");
    }
    if (!PKCE_VALUE.test(verifier) || s256(verifier) !== row.code_challenge) {
      return invalidGrant("code_verifier does not match the code_challenge.");
    }
    if (form.resource !== undefined && canonicalResource(form.resource) !== row.resource) {
      return oauthError(400, "invalid_target", `resource must be ${row.resource}.`, NO_STORE);
    }

    // Every check passed: only now mint the independent Supabase session the
    // grant resolves tool calls with, as /mcp-login does for a bearer token.
    const { data: owner, error: ownerError } = await db.auth.admin.getUserById(row.user_id);
    if (ownerError || !owner.user?.email) return invalidGrant("The account behind this code no longer exists.");
    const minted = await mintIndependentRefreshToken(owner.user.email, deps);
    if (!minted.ok) return oauthError(500, "server_error", "Could not issue tokens.", NO_STORE);

    const t = issueTokens();
    const { error: insertError } = await db.from("mcp_sessions").insert({
      user_id: row.user_id,
      token: sha256Hex(t.access),
      refresh_token: minted.refreshToken,
      client_id: row.client_id,
      resource: row.resource,
      access_expires_at: t.expiresAt,
      oauth_refresh_token: sha256Hex(t.refresh),
    });
    if (insertError) {
      console.error("mcp_sessions insert failed", insertError);
      return oauthError(500, "server_error", "Could not issue tokens.", NO_STORE);
    }
    return tokenResponse(t);
  }

  if (form.grant_type === "refresh_token") {
    const refresh = form.refresh_token;
    if (!refresh || !clientId) return oauthError(400, "invalid_request", "refresh_token and client_id are required.", NO_STORE);
    const resource = form.resource === undefined ? undefined : canonicalResource(form.resource);
    if (resource === null) return oauthError(400, "invalid_target", "resource is not a valid URI.", NO_STORE);

    // One conditional UPDATE rotates both tokens: of two requests racing with
    // the same refresh token, only the first matches a row.
    const t = issueTokens();
    let update = db
      .from("mcp_sessions")
      .update({ token: sha256Hex(t.access), oauth_refresh_token: sha256Hex(t.refresh), access_expires_at: t.expiresAt })
      .eq("oauth_refresh_token", sha256Hex(refresh))
      .eq("client_id", clientId);
    if (resource !== undefined) update = update.eq("resource", resource);
    const { data, error } = await update.select("id");
    if (error) {
      console.error("mcp_sessions refresh failed", error);
      return oauthError(500, "server_error", "Could not refresh the tokens.", NO_STORE);
    }
    if (!((data as unknown[] | null) ?? []).length) {
      return invalidGrant("The refresh token is invalid, was already used, or the connection was revoked.");
    }
    return tokenResponse(t);
  }

  return oauthError(400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token.", NO_STORE);
}
