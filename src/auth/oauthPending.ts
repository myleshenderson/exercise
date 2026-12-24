/**
 * MCP OAuth (AI-890): an MCP client such as claude.ai opens `/oauth/authorize`
 * with the authorization request in the query string. A signed-out visitor
 * signs in by magic link, and Supabase sends the link back to the Site URL
 * (the app root), so the request would be lost. Sign-in saves the full
 * authorize URL here first, and the signed-in app resumes it once.
 *
 * localStorage, not sessionStorage: the magic link usually opens in a new tab.
 * Every access is guarded, since storage can be unavailable (private windows,
 * blocked site data); then the person starts the connection again from the client.
 */
const KEY = "exercise.oauthAuthorizePending";
const MAX_AGE_MS = 30 * 60 * 1000;

export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";

export function isOAuthAuthorizePath(pathname: string): boolean {
  return pathname.replace(/\/+$/, "").endsWith(OAUTH_AUTHORIZE_PATH);
}

export function savePendingAuthorize(href: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ href, at: Date.now() }));
  } catch {
    // Storage unavailable: the connection has to be started again after sign-in.
  }
}

/** The saved authorize URL if one is fresh, removing it either way. */
export function takePendingAuthorize(now = Date.now()): string | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    localStorage.removeItem(KEY);
    const saved = JSON.parse(raw) as { href?: unknown; at?: unknown };
    if (typeof saved.href !== "string" || typeof saved.at !== "number" || now - saved.at > MAX_AGE_MS) return null;
    const url = new URL(saved.href);
    // Only ever resume this app's own authorize page.
    if (url.origin !== window.location.origin || !isOAuthAuthorizePath(url.pathname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function clearPendingAuthorize(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing to clear.
  }
}
