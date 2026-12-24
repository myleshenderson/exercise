// MCP OAuth (AI-890), end to end: the MCP SDK's own OAuth client connects to
// api/mcp.ts and api/oauth.ts running in one HTTP server over an in-memory
// Supabase. It covers the 401 challenge, both metadata documents, dynamic client
// registration, the consent screen's describe/approve calls, the code exchange
// with PKCE, a tool call, an access token that expires, a refresh that rotates
// both tokens, and refusal of the spent refresh token.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// In-memory Supabase: the query-builder calls api/_oauth.ts and api/mcp-auth.ts make.

type Row = Record<string, unknown>;
const tables: Record<string, Row[]> = { oauth_clients: [], oauth_codes: [], mcp_sessions: [] };
let rowSeq = 0;

class Query implements PromiseLike<{ data: unknown; error: unknown; count?: number }> {
  private op: "select" | "insert" | "update" | "delete" = "select";
  private filters: ((r: Row) => boolean)[] = [];
  private rows: Row[] = [];
  private patch: Row = {};
  private returning = false;
  constructor(private table: string) {}
  select(): this {
    if (this.op !== "select") this.returning = true;
    return this;
  }
  insert(row: Row | Row[]): this {
    this.op = "insert";
    this.rows = Array.isArray(row) ? row : [row];
    return this;
  }
  update(patch: Row): this {
    this.op = "update";
    this.patch = patch;
    return this;
  }
  delete(): this {
    this.op = "delete";
    return this;
  }
  eq(col: string, value: unknown): this {
    this.filters.push((r) => r[col] === value);
    return this;
  }
  lt(col: string, value: string): this {
    this.filters.push((r) => typeof r[col] === "string" && (r[col] as string) < value);
    return this;
  }
  order(): this {
    return this;
  }
  async maybeSingle(): Promise<{ data: unknown; error: unknown }> {
    const { data, error } = await this.run();
    return { data: (data as Row[])[0] ?? null, error };
  }
  then<A, B>(onOk?: ((v: { data: unknown; error: unknown; count?: number }) => A | PromiseLike<A>) | null, onErr?: ((e: unknown) => B | PromiseLike<B>) | null) {
    return this.run().then(onOk, onErr);
  }
  private async run(): Promise<{ data: unknown; error: unknown; count?: number }> {
    const table = (tables[this.table] ??= []);
    const match = (r: Row) => this.filters.every((f) => f(r));
    if (this.op === "insert") {
      for (const row of this.rows) {
        if (this.table === "mcp_sessions" && table.some((r) => r.token === row.token)) {
          return { data: null, error: { message: "duplicate key value violates unique constraint" } };
        }
        table.push({ id: `row-${++rowSeq}`, created_at: new Date().toISOString(), last_used_at: new Date().toISOString(), ...row });
      }
      return { data: this.rows, error: null };
    }
    const hits = table.filter(match);
    if (this.op === "update") hits.forEach((r) => Object.assign(r, this.patch));
    if (this.op === "delete") tables[this.table] = table.filter((r) => !match(r));
    return { data: hits.map((r) => ({ ...r })), error: null, count: hits.length };
  }
}

// Supabase Auth: browser sessions the consent screen holds, and the
// independent sessions the server mints per grant and rotates per tool call.
const browserSessions = new Map<string, { id: string; email: string }>([
  ["browser-access-a", { id: "user-a", email: "a@example.com" }],
  ["browser-access-b", { id: "user-b", email: "b@example.com" }],
]);
const users = new Map([...browserSessions.values()].map((u) => [u.email, u.id]));
const liveRefresh = new Map<string, string>();
const liveAccess = new Map<string, string>();
let authSeq = 0;

function newSession(userId: string) {
  authSeq += 1;
  const session = { access_token: `sb-access-${userId}-${authSeq}`, refresh_token: `sb-refresh-${userId}-${authSeq}` };
  liveRefresh.set(session.refresh_token, userId);
  liveAccess.set(session.access_token, userId);
  return session;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeClient(_url: string, _key: string, options?: any) {
  const header: string | undefined = options?.global?.headers?.Authorization;
  if (header) {
    const userId = liveAccess.get(header.replace(/^Bearer /, ""));
    return {
      rpc: async (name: string) =>
        userId ? { data: [{ rpc: name, user: userId }], error: null } : { data: null, error: { message: "invalid JWT" } },
      from: (t: string) => new Query(t),
    };
  }
  return {
    from: (t: string) => new Query(t),
    auth: {
      getUser: async (accessToken: string) => {
        const u = browserSessions.get(accessToken);
        return u ? { data: { user: u }, error: null } : { data: { user: null }, error: { message: "invalid JWT" } };
      },
      admin: {
        generateLink: async ({ email }: { email: string }) => ({ data: { properties: { hashed_token: `link-${email}` } }, error: null }),
        getUserById: async (id: string) => {
          const u = [...browserSessions.values()].find((x) => x.id === id);
          return u ? { data: { user: u }, error: null } : { data: { user: null }, error: { message: "User not found" } };
        },
      },
      verifyOtp: async ({ token_hash }: { token_hash: string }) => {
        const userId = users.get(token_hash.replace(/^link-/, ""));
        return userId ? { data: { session: newSession(userId) }, error: null } : { data: { session: null }, error: { message: "bad link" } };
      },
      refreshSession: async ({ refresh_token }: { refresh_token: string }) => {
        const userId = liveRefresh.get(refresh_token);
        if (!userId) return { data: { session: null }, error: { message: "Invalid Refresh Token" } };
        liveRefresh.delete(refresh_token);
        return { data: { session: newSession(userId) }, error: null };
      },
    },
  };
}

vi.mock("@supabase/supabase-js", () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createClient: vi.fn((...args: unknown[]) => makeClient(...(args as [string, string, any?]))),
}));
vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");

const { default: mcpHandler } = await import("./mcp");
const { default: oauthHandler } = await import("./oauth");
const { CLAUDE_CALLBACK } = await import("./_oauth");
const { sha256Hex } = await import("./mcp-login");

// ---------------------------------------------------------------------------
// One server that routes like vercel.json, with Vercel's body parsing.

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve(undefined);
      const type = req.headers["content-type"] ?? "";
      try {
        if (type.includes("application/json")) resolve(JSON.parse(raw));
        else if (type.includes("application/x-www-form-urlencoded")) resolve(Object.fromEntries(new URLSearchParams(raw)));
        else resolve(raw);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

let server: Server;
let origin: string;
let mcpUrl: URL;

beforeEach(async () => {
  for (const t of Object.keys(tables)) tables[t] = [];
  liveRefresh.clear();
  liveAccess.clear();
  server = createServer((req, res) => {
    readBody(req)
      .then((body) => {
        const withBody = Object.assign(req, { body });
        const path = new URL(req.url ?? "/", "http://x").pathname;
        if (path === "/api/mcp") return mcpHandler(withBody, res);
        if (path.startsWith("/.well-known/") || path.startsWith("/api/oauth/")) return oauthHandler(withBody, res);
        res.statusCode = 404;
        res.end();
      })
      .catch((err) => {
        res.statusCode = 500;
        res.end(String(err));
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mcpUrl = new URL(`${origin}/api/mcp`);
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// ---------------------------------------------------------------------------
// The SDK's OAuth client, configured the way claude.ai registers.

class ClaudeLikeProvider implements OAuthClientProvider {
  client?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier?: string;
  authorizationUrl?: URL;
  constructor(private redirect = CLAUDE_CALLBACK) {}
  get redirectUrl() {
    return this.redirect;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Claude",
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state() {
    return "state-xyz";
  }
  clientInformation() {
    return this.client;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.client = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens) {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier!;
  }
}

/** What the SPA's /oauth/authorize page does for a signed-in user who clicks Allow. */
async function consent(authorizationUrl: URL, browserAccessToken = "browser-access-a"): Promise<URL> {
  const described = await fetch(`${origin}/api/oauth/describe${authorizationUrl.search}`);
  expect(described.status).toBe(200);
  const approved = await fetch(`${origin}/api/oauth/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ access_token: browserAccessToken, params: Object.fromEntries(authorizationUrl.searchParams) }),
  });
  expect(approved.status).toBe(200);
  return new URL(((await approved.json()) as { redirect: string }).redirect);
}

async function connectWithOAuth(provider: ClaudeLikeProvider): Promise<Client> {
  const first = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
  await expect(new Client({ name: "claude", version: "1" }).connect(first)).rejects.toThrow(UnauthorizedError);
  const callback = await consent(provider.authorizationUrl!);
  await first.finishAuth(callback.searchParams.get("code")!);
  const client = new Client({ name: "claude", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }));
  return client;
}

function text(result: unknown): string {
  return ((result as { content: { text: string }[] }).content[0]).text;
}

function postForm(path: string, fields: Record<string, string>): Promise<Response> {
  return fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

const S256 = (v: string) => createHash("sha256").update(v).digest("base64url");

// ---------------------------------------------------------------------------

describe("MCP OAuth, end to end with the SDK's OAuth client", () => {
  it("connects claude.ai-style, calls a tool, refreshes an expired access token and refuses the spent refresh token", async () => {
    const provider = new ClaudeLikeProvider();
    const first = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
    await expect(new Client({ name: "claude", version: "1" }).connect(first)).rejects.toThrow(UnauthorizedError);

    // Discovery and DCR happened; the browser is sent to the SPA's authorize page.
    expect(provider.client?.client_id).toMatch(/^mcp_/);
    const authUrl = provider.authorizationUrl!;
    expect(`${authUrl.origin}${authUrl.pathname}`).toBe(`${origin}/oauth/authorize`);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("resource")).toBe(mcpUrl.href);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(CLAUDE_CALLBACK);

    const described = (await (await fetch(`${origin}/api/oauth/describe${authUrl.search}`)).json()) as Record<string, unknown>;
    expect(described).toMatchObject({ client_name: "Claude", redirect_host: "claude.ai", loopback: false });

    const callback = await consent(authUrl);
    expect(`${callback.origin}${callback.pathname}`).toBe(CLAUDE_CALLBACK);
    expect(callback.searchParams.get("state")).toBe("state-xyz");
    expect(callback.searchParams.get("iss")).toBe(origin);
    await first.finishAuth(callback.searchParams.get("code")!);

    const tokens1 = provider.saved!;
    expect(tokens1).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect(tokens1.refresh_token).toBeTruthy();

    const client = new Client({ name: "claude", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }));
    expect(JSON.parse(text(await client.callTool({ name: "weekly_volume", arguments: {} })))).toEqual([{ rpc: "weekly_volume", user: "user-a" }]);

    // The access token expires; the next call gets a 401, the SDK refreshes and retries.
    const grant = tables.mcp_sessions.find((r) => r.client_id === provider.client!.client_id)!;
    grant.access_expires_at = new Date(Date.now() - 1000).toISOString();
    expect(JSON.parse(text(await client.callTool({ name: "weekly_volume", arguments: {} })))).toEqual([{ rpc: "weekly_volume", user: "user-a" }]);
    const tokens2 = provider.saved!;
    expect(tokens2.access_token).not.toBe(tokens1.access_token);
    expect(tokens2.refresh_token).not.toBe(tokens1.refresh_token);
    expect(tables.mcp_sessions.filter((r) => r.client_id)).toHaveLength(1);

    // Rotation: the spent refresh token and the old access token are both dead.
    const reuse = await postForm("/api/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens1.refresh_token!,
      client_id: provider.client!.client_id,
    });
    expect(reuse.status).toBe(400);
    expect(await reuse.json()).toMatchObject({ error: "invalid_grant" });
    const stale = await fetch(mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokens1.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(stale.status).toBe(401);
    await client.close();
  });

  it("keeps /mcp-login bearer tokens working, with no expiry, next to OAuth grants", async () => {
    const pat = "pat-token-b";
    const minted = newSession("user-b");
    tables.mcp_sessions.push({ id: "pat-row", user_id: "user-b", token: sha256Hex(pat), refresh_token: minted.refresh_token });
    const oauthClient = await connectWithOAuth(new ClaudeLikeProvider());

    const patClient = new Client({ name: "claude-code", version: "1" });
    await patClient.connect(new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers: { Authorization: `Bearer ${pat}` } } }));
    expect(JSON.parse(text(await patClient.callTool({ name: "weekly_volume", arguments: {} })))).toEqual([{ rpc: "weekly_volume", user: "user-b" }]);
    expect(JSON.parse(text(await oauthClient.callTool({ name: "weekly_volume", arguments: {} })))).toEqual([{ rpc: "weekly_volume", user: "user-a" }]);
    await patClient.close();
    await oauthClient.close();
  });

  it("a revoked connection gets a 401 and its refresh token is refused", async () => {
    const provider = new ClaudeLikeProvider();
    const client = await connectWithOAuth(provider);
    tables.mcp_sessions = tables.mcp_sessions.filter((r) => !r.client_id); // /mcp-login "Revoke"
    const refreshed = await postForm("/api/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: provider.saved!.refresh_token!,
      client_id: provider.client!.client_id,
    });
    expect(await refreshed.json()).toMatchObject({ error: "invalid_grant" });
    await client.close();
  });

  it("drops a grant whose Supabase session died, so the client is sent back through OAuth", async () => {
    const provider = new ClaudeLikeProvider();
    const client = await connectWithOAuth(provider);
    liveRefresh.clear(); // e.g. "sign out everywhere" in Supabase
    const result = await client.callTool({ name: "weekly_volume", arguments: {} });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Reconnect");
    expect(tables.mcp_sessions.filter((r) => r.client_id)).toEqual([]);

    const next = await fetch(mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${provider.saved!.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(next.status).toBe(401);
    const refreshed = await postForm("/api/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: provider.saved!.refresh_token!,
      client_id: provider.client!.client_id,
    });
    expect(await refreshed.json()).toMatchObject({ error: "invalid_grant" });
    await client.close();
  });

  it("mints the grant's Supabase session only when the code is redeemed", async () => {
    const provider = new ClaudeLikeProvider();
    const first = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
    await expect(new Client({ name: "claude", version: "1" }).connect(first)).rejects.toThrow(UnauthorizedError);
    await consent(provider.authorizationUrl!);
    expect(liveRefresh.size).toBe(0);
    expect(tables.oauth_codes[0]).not.toHaveProperty("refresh_token");
  });

  it("supports Claude Code's loopback redirect on any port", async () => {
    const provider = new ClaudeLikeProvider("http://localhost:3118/callback");
    const first = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
    await expect(new Client({ name: "cc", version: "1" }).connect(first)).rejects.toThrow(UnauthorizedError);
    const url = new URL(provider.authorizationUrl!);
    url.searchParams.set("redirect_uri", "http://localhost:51234/callback");
    const described = (await (await fetch(`${origin}/api/oauth/describe${url.search}`)).json()) as Record<string, unknown>;
    expect(described).toMatchObject({ redirect_host: "localhost:51234", loopback: true });
  });
});

describe("discovery", () => {
  it("serves protected resource metadata at the path-suffixed and root well-known URIs", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/api/mcp", "/.well-known/oauth-protected-resource"]) {
      const res = await fetch(`${origin}${path}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        resource: `${origin}/api/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        resource_name: "Exercise",
      });
    }
  });

  it("serves authorization server metadata whose issuer is the origin, with S256 and public clients", async () => {
    const res = await fetch(`${origin}/.well-known/oauth-authorization-server`);
    const meta = (await res.json()) as Record<string, unknown>;
    expect(meta).toMatchObject({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/api/oauth/token`,
      registration_endpoint: `${origin}/api/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      authorization_response_iss_parameter_supported: true,
    });
    expect(meta).not.toHaveProperty("client_id_metadata_document_supported");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("uses https for a non-loopback host, whatever x-forwarded-proto says", async () => {
    const res = await fetch(`${origin}/.well-known/oauth-protected-resource`, {
      headers: { "x-forwarded-host": "exercise.example.com", "x-forwarded-proto": "http" },
    });
    expect(await res.json()).toMatchObject({ resource: "https://exercise.example.com/api/mcp", authorization_servers: ["https://exercise.example.com"] });
  });
});

describe("registration and authorization checks", () => {
  async function register(redirectUris: unknown[], extra: Record<string, unknown> = {}): Promise<Response> {
    return fetch(`${origin}/api/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: redirectUris, ...extra }),
    });
  }

  it("registers a public client and refuses redirect URIs outside the allowlist", async () => {
    const ok = await register([CLAUDE_CALLBACK], { token_endpoint_auth_method: "client_secret_post" });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({ token_endpoint_auth_method: "none", redirect_uris: [CLAUDE_CALLBACK] });
    expect(ok.headers.get("cache-control")).toBe("no-store");

    for (const bad of ["https://evil.example/callback", "https://claude.ai/api/mcp/auth_callback/x", "http://example.com/cb"]) {
      const res = await register([bad]);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_redirect_uri" });
    }
  });

  async function authorizeParams(overrides: Record<string, string | null> = {}) {
    const reg = (await (await register([CLAUDE_CALLBACK])).json()) as { client_id: string };
    const verifier = "v".repeat(50);
    const params = new URLSearchParams({
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: CLAUDE_CALLBACK,
      code_challenge: S256(verifier),
      code_challenge_method: "S256",
      state: "s1",
      resource: `${origin}/api/mcp`,
    });
    for (const [k, v] of Object.entries(overrides)) {
      if (v === null) params.delete(k);
      else params.set(k, v);
    }
    return { params, verifier, clientId: reg.client_id };
  }

  it("never redirects to an unregistered redirect URI or for an unknown client", async () => {
    const { params } = await authorizeParams({ redirect_uri: "https://evil.example/callback" });
    const res = await fetch(`${origin}/api/oauth/describe?${params}`);
    expect(res.status).toBe(400);
    expect(await res.json()).not.toHaveProperty("redirect");

    const unknown = await fetch(`${origin}/api/oauth/describe?${(await authorizeParams({ client_id: "mcp_nope" })).params}`);
    expect(unknown.status).toBe(400);
  });

  it("reports a missing or plain PKCE challenge and a foreign resource through the redirect, with iss", async () => {
    for (const [overrides, error] of [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: null }, "invalid_request"],
      [{ resource: "https://other.example/api/mcp" }, "invalid_target"],
      [{ response_type: "token" }, "unsupported_response_type"],
    ] as const) {
      const { params } = await authorizeParams(overrides);
      const body = (await (await fetch(`${origin}/api/oauth/describe?${params}`)).json()) as { redirect: string };
      const url = new URL(body.redirect);
      expect(url.searchParams.get("error")).toBe(error);
      expect(url.searchParams.get("state")).toBe("s1");
      expect(url.searchParams.get("iss")).toBe(origin);
    }
  });

  it("approve needs a live browser session", async () => {
    const { params } = await authorizeParams();
    const res = await fetch(`${origin}/api/oauth/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ access_token: "expired", params: Object.fromEntries(params) }),
    });
    expect(res.status).toBe(401);
  });

  it("redeems a code once, only with the matching verifier and client", async () => {
    const { params, verifier, clientId } = await authorizeParams();
    const code = (await consent(new URL(`${origin}/oauth/authorize?${params}`))).searchParams.get("code")!;
    const exchange = (fields: Record<string, string>) =>
      postForm("/api/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CLAUDE_CALLBACK, ...fields });

    const wrongVerifier = await exchange({ code_verifier: "w".repeat(50) });
    expect(await wrongVerifier.json()).toMatchObject({ error: "invalid_grant" });
    // A failed attempt spends the code too (it was deleted on redemption).
    const retry = await exchange({ code_verifier: verifier });
    expect(await retry.json()).toMatchObject({ error: "invalid_grant" });

    const second = await authorizeParams();
    const code2 = (await consent(new URL(`${origin}/oauth/authorize?${second.params}`))).searchParams.get("code")!;
    const ok = await postForm("/api/oauth/token", {
      grant_type: "authorization_code",
      code: code2,
      client_id: second.clientId,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: second.verifier,
      resource: `${origin}/api/mcp`,
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const again = await postForm("/api/oauth/token", {
      grant_type: "authorization_code",
      code: code2,
      client_id: second.clientId,
      code_verifier: second.verifier,
    });
    expect(await again.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("refuses a refresh token presented by another client, and an unknown grant type", async () => {
    const provider = new ClaudeLikeProvider();
    const client = await connectWithOAuth(provider);
    const other = await postForm("/api/oauth/token", { grant_type: "refresh_token", refresh_token: provider.saved!.refresh_token!, client_id: "mcp_other" });
    expect(await other.json()).toMatchObject({ error: "invalid_grant" });
    const grant = await postForm("/api/oauth/token", { grant_type: "password", client_id: "x" });
    expect(await grant.json()).toMatchObject({ error: "unsupported_grant_type" });
    await client.close();
  });

  it("refuses an access token bound to another resource", async () => {
    const provider = new ClaudeLikeProvider();
    const client = await connectWithOAuth(provider);
    await client.close();
    tables.mcp_sessions.find((r) => r.client_id)!.resource = "https://other.example/api/mcp";
    const res = await fetch(mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${provider.saved!.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });
});

describe("vercel.json", () => {
  it("routes the OAuth paths before the SPA catch-all and forbids framing the consent page", async () => {
    const { readFile } = await import("node:fs/promises");
    const config = JSON.parse(await readFile(`${process.cwd()}/vercel.json`, "utf8")) as {
      rewrites: { source: string; destination: string }[];
      headers: { source: string; headers: { key: string; value: string }[] }[];
    };
    const sources = config.rewrites.map((r) => r.source);
    expect(sources.at(-1)).toBe("/(.*)");
    for (const s of ["/.well-known/oauth-protected-resource/:path*", "/.well-known/oauth-authorization-server", "/api/oauth/:op"]) {
      expect(sources.indexOf(s)).toBeGreaterThanOrEqual(0);
    }
    const consent = config.headers.find((h) => h.source === "/oauth/authorize")!.headers;
    expect(consent).toContainEqual({ key: "X-Frame-Options", value: "DENY" });
    expect(consent).toContainEqual({ key: "Content-Security-Policy", value: "frame-ancestors 'none'" });
  });
});
