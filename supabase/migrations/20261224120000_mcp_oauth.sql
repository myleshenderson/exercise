-- MCP OAuth (AI-890): the claude.ai connector signs in with OAuth 2.1
-- (authorization code + PKCE, dynamic client registration, rotating refresh
-- tokens) instead of a pasted /mcp-login bearer token.
--
-- Same protection as mcp_sessions (0004/0009): RLS on with NO policies, and
-- grants only to service_role, which api/_oauth.ts and api/mcp-auth.ts use.
-- Every token-like value (authorization code, access token, refresh token) is
-- stored as sha256 hex, never raw.

-- Clients registered through RFC 7591 dynamic client registration
-- (api/oauth/register). Public clients only: no secret is issued.
create table oauth_clients (
  client_id text primary key,
  client_name text,
  redirect_uris text[] not null,
  created_at timestamptz not null default now()
);

-- Authorization codes between the consent screen (api/oauth/approve) and the
-- token endpoint. Single use: the token endpoint deletes the row as it redeems
-- it. refresh_token is the independent Supabase refresh token minted at
-- approval, which moves to the mcp_sessions row on redemption.
create table oauth_codes (
  code text primary key,
  client_id text not null references oauth_clients (client_id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  resource text not null,
  refresh_token text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- An OAuth grant is an mcp_sessions row with client_id set: `token` holds the
-- current access token's hash (expiring at access_expires_at, valid only for
-- `resource`), and oauth_refresh_token the current refresh token's hash, both
-- replaced on every refresh. /mcp-login bearer tokens leave all four null and
-- never expire, as before.
alter table mcp_sessions
  add column client_id text references oauth_clients (client_id) on delete cascade,
  add column resource text,
  add column access_expires_at timestamptz,
  add column oauth_refresh_token text;

create unique index mcp_sessions_oauth_refresh_token_idx
  on mcp_sessions (oauth_refresh_token)
  where oauth_refresh_token is not null;

alter table oauth_clients enable row level security;
alter table oauth_codes enable row level security;

grant select, insert on public.oauth_clients to service_role;
grant select, insert, delete on public.oauth_codes to service_role;
-- 0009 granted select, insert, update only, so the /mcp-login "Revoke" button
-- (api/mcp-sessions.ts DELETE) could not delete a row; revoking an OAuth
-- connection needs it too.
grant delete on public.mcp_sessions to service_role;

notify pgrst, 'reload schema';
