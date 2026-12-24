import { useEffect, useState } from "react";
import { appPath, isStarkeepBackend } from "../auth/backend";
import { clearPendingAuthorize } from "../auth/oauthPending";
import { loadSupabase } from "../auth/supabase";

/**
 * The OAuth authorization endpoint's page (AI-890). An MCP client (claude.ai)
 * sends the signed-in user here; the server validates the request
 * (`api/oauth/describe`), the user allows or denies, and on allow the server
 * issues the authorization code (`api/oauth/approve`) and names the redirect.
 * The page never builds a redirect itself: every URL it navigates to came
 * from the server, which only redirects to a client's registered URI.
 */
interface Description {
  client_name: string;
  redirect_host: string;
  loopback: boolean;
  deny_redirect: string;
}

type State =
  | { kind: "loading" }
  | { kind: "consent"; d: Description; email: string | null }
  | { kind: "working" }
  | { kind: "error"; message: string };

function authorizeParams(): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(window.location.search));
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error_description?: string };
    if (body.error_description) return body.error_description;
  } catch {
    // Fall through to the generic message.
  }
  return "Something went wrong. Start the connection again from the app you were connecting.";
}

export default function OAuthAuthorize() {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    clearPendingAuthorize();
    if (isStarkeepBackend()) {
      setState({ kind: "error", message: "This deployment doesn't support OAuth connections." });
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${appPath("api/oauth/describe")}${window.location.search}`);
        if (!res.ok) {
          if (!cancelled) setState({ kind: "error", message: await errorMessage(res) });
          return;
        }
        const body = (await res.json()) as Description | { redirect: string };
        if ("redirect" in body) {
          window.location.replace(body.redirect);
          return;
        }
        const { data } = await (await loadSupabase()).auth.getSession();
        if (!cancelled) setState({ kind: "consent", d: body, email: data?.session?.user?.email ?? null });
      } catch {
        if (!cancelled) setState({ kind: "error", message: "Couldn't load this request. Check your connection and try again." });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function allow() {
    setState({ kind: "working" });
    try {
      const { data } = await (await loadSupabase()).auth.getSession();
      const accessToken = data?.session?.access_token;
      if (!accessToken) {
        setState({ kind: "error", message: "Your session has expired. Reload this page to sign in again." });
        return;
      }
      const res = await fetch(appPath("api/oauth/approve"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ access_token: accessToken, params: authorizeParams() }),
      });
      if (!res.ok) {
        setState({ kind: "error", message: await errorMessage(res) });
        return;
      }
      const { redirect } = (await res.json()) as { redirect: string };
      window.location.assign(redirect);
    } catch {
      setState({ kind: "error", message: "Couldn't finish connecting. Check your connection and try again." });
    }
  }

  if (state.kind === "loading" || state.kind === "working") {
    return <div className="p-6">{state.kind === "loading" ? "Loading…" : "Connecting…"}</div>;
  }
  if (state.kind === "error") {
    return (
      <div className="mx-auto max-w-sm space-y-3 p-6">
        <h1 className="text-2xl font-bold">Can't connect</h1>
        <p role="alert" className="text-sm text-gray-700">
          {state.message}
        </p>
      </div>
    );
  }

  const { d, email } = state;
  return (
    <div className="mx-auto max-w-sm space-y-4 p-6">
      <h1 className="text-2xl font-bold">Connect {d.client_name}</h1>
      <p className="text-sm text-gray-700">
        <strong>{d.client_name}</strong> wants to use your Exercise data
        {email ? (
          <>
            {" "}
            as <strong>{email}</strong>
          </>
        ) : null}
        . It will be able to read your workouts, rides and weight, and change your programs, day templates and
        exercises, through the same tools as the MCP screen lists.
      </p>
      <p className="text-sm text-gray-700" data-testid="redirect-host">
        After you allow it, you'll go back to <strong>{d.redirect_host}</strong>.
      </p>
      {d.loopback && (
        <p role="alert" className="rounded-lg bg-yellow-50 p-3 text-sm text-yellow-900">
          This app returns to an address on your own computer. Allow it only if you just started this connection
          from an app you trust, such as Claude Code.
        </p>
      )}
      <div className="flex gap-3">
        <button
          type="button"
          onClick={() => window.location.assign(d.deny_redirect)}
          className="flex-1 rounded-lg border p-3 font-semibold"
        >
          Deny
        </button>
        <button type="button" onClick={allow} className="flex-1 rounded-lg bg-black p-3 font-semibold text-white">
          Allow
        </button>
      </div>
      <p className="text-xs text-gray-500">You can disconnect it at any time from the MCP screen.</p>
    </div>
  );
}
