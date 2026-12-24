import type { SupabaseClient } from "@supabase/supabase-js";
import { sha256Hex } from "./mcp-login.js";

export type IdentityResult =
  | { ok: true; userId: string; accessToken: string }
  | { ok: false; error: string };

interface AuthDeps {
  // Never call .auth methods on this client: supabase-js updates a client's ambient
  // session whenever its own .auth.refreshSession()/setSession() succeeds, and every
  // subsequent .from() call on that same client instance then authenticates as that
  // session's user instead of the service-role key it was created with. mcp_sessions
  // grants only service_role, not authenticated, so that swap breaks this write with
  // 42501 "permission denied for table mcp_sessions" — reproduced only in production,
  // since unit tests mock .from and .auth on one object and can't see the real
  // cross-call session mutation. Use authClient for the refresh exchange instead.
  client: Pick<SupabaseClient, "from">;
  authClient: Pick<SupabaseClient, "auth">;
}

interface SessionRow {
  id: string;
  user_id: string;
  refresh_token: string;
  client_id?: string | null;
}

export type BearerCheck =
  | { ok: true }
  | { ok: false; status: 401; error?: "invalid_token"; description: string }
  | { ok: false; status: 503; description: string };

/**
 * The HTTP-level gate api/mcp.ts applies to every request before the MCP SDK
 * runs (AI-890): a missing, unknown, revoked or expired token, or an OAuth
 * access token issued for another resource, gets a 401 so the client starts
 * (or refreshes) OAuth. A plain lookup, no Supabase refresh: resolveIdentity
 * still rotates the stored refresh token lazily, on the first tool call.
 *
 * /mcp-login tokens have no access_expires_at or resource and pass as before.
 */
export async function checkBearer(
  bearerToken: string | undefined,
  resourceUrl: string,
  client: Pick<SupabaseClient, "from">,
): Promise<BearerCheck> {
  if (!bearerToken) {
    return { ok: false, status: 401, description: "Missing bearer token. Connect with OAuth, or create a token at /mcp-login." };
  }
  const { data, error } = await client
    .from("mcp_sessions")
    .select("id, resource, access_expires_at")
    .eq("token", sha256Hex(bearerToken))
    .maybeSingle();
  if (error) {
    console.error("mcp_sessions lookup failed", error);
    return { ok: false, status: 503, description: "Could not verify your session right now. Please try again." };
  }
  const row = data as { id: string; resource?: string | null; access_expires_at?: string | null } | null;
  if (!row) return { ok: false, status: 401, error: "invalid_token", description: "The token is invalid or was revoked." };
  if (row.access_expires_at && Date.parse(row.access_expires_at) <= Date.now()) {
    return { ok: false, status: 401, error: "invalid_token", description: "The access token has expired." };
  }
  if (row.resource && row.resource !== resourceUrl) {
    return { ok: false, status: 401, error: "invalid_token", description: "The access token was issued for another resource." };
  }
  return { ok: true };
}

const REMINT_HINT = "Please re-mint a token from /mcp-login.";
const SESSION_EXPIRED: IdentityResult = { ok: false, error: `Your MCP session has expired. ${REMINT_HINT}` };

// Supabase refresh tokens are single-use, and a client can legitimately have several
// tool calls for the same session in flight at once (each a separate stateless
// invocation of this route) — so more than one may read the same not-yet-rotated
// refresh_token before any of them writes the rotated value back. Bounded by the
// number of tools this route exposes: that's the realistic ceiling on how many calls
// for one session could race each other.
const MAX_REFRESH_ATTEMPTS = 3;

async function fetchSessionRow(
  bearerToken: string,
  client: AuthDeps["client"],
): Promise<{ row: SessionRow | null; error: unknown }> {
  const { data, error } = await client
    .from("mcp_sessions")
    .select("id, user_id, refresh_token, client_id")
    .eq("token", sha256Hex(bearerToken))
    .maybeSingle();
  return { row: (data as SessionRow | null) ?? null, error };
}

// Every mcp_sessions row stores a Supabase refresh_token, which Supabase rotates on
// each use — so the row is only ever good for one exchange before it must be
// rewritten. Called once per tool invocation (never for initialize/tools-list, which
// don't need a user identity), this looks the bearer token up, exchanges its stored
// refresh_token for a live access_token, and writes the newly-rotated refresh_token
// back so the next call still has a usable one.
export async function resolveIdentity(bearerToken: string | undefined, deps: AuthDeps): Promise<IdentityResult> {
  if (!bearerToken) {
    return { ok: false, error: `Missing bearer token. ${REMINT_HINT}` };
  }

  const { row, error: lookupError } = await fetchSessionRow(bearerToken, deps.client);

  if (lookupError) {
    console.error("mcp_sessions lookup failed", lookupError);
    return { ok: false, error: "Could not verify your session right now. Please try again." };
  }
  if (!row) {
    return { ok: false, error: `Invalid bearer token. ${REMINT_HINT}` };
  }

  // An OAuth grant whose Supabase session died (session timeout, sign-out
  // everywhere, reuse detection) can never recover: drop the row, so the next
  // request is a 401 and the next refresh an invalid_grant, and the client
  // (claude.ai) asks the user to reconnect instead of failing every tool call.
  const expired = async (): Promise<IdentityResult> => {
    if (!row.client_id) return SESSION_EXPIRED;
    const { error } = await deps.client.from("mcp_sessions").delete().eq("id", row.id);
    if (error) console.error("mcp_sessions delete of an expired OAuth grant failed", error);
    return { ok: false, error: "This connection has expired. Reconnect it from your MCP client to sign in again." };
  };

  let current = row;
  for (let attempt = 1; attempt <= MAX_REFRESH_ATTEMPTS; attempt++) {
    const { data: refreshed, error: refreshError } = await deps.authClient.auth.refreshSession({
      refresh_token: current.refresh_token,
    });

    if (refreshError || !refreshed.session) {
      if (attempt === MAX_REFRESH_ATTEMPTS) return expired();

      // The exchange may have failed because a concurrent call for this same session
      // already consumed this refresh_token and rotated it — re-read the row and, if
      // someone else's rotation landed, retry with their value instead of failing.
      const { row: latest, error: refetchError } = await fetchSessionRow(bearerToken, deps.client);
      if (refetchError || !latest || latest.refresh_token === current.refresh_token) return expired();
      current = latest;
      continue;
    }

    const { error: updateError } = await deps.client
      .from("mcp_sessions")
      .update({ refresh_token: refreshed.session.refresh_token, last_used_at: new Date().toISOString() })
      .eq("id", current.id);

    if (updateError) {
      return { ok: false, error: `Could not persist the refreshed session. ${REMINT_HINT}` };
    }

    return { ok: true, userId: current.user_id, accessToken: refreshed.session.access_token };
  }

  return expired();
}
