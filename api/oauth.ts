import type { IncomingMessage, ServerResponse } from "node:http";
import { createClient } from "@supabase/supabase-js";
import { requiredEnv } from "./_env.js";
import {
  approveAuthorization,
  authorizationServerMetadata,
  describeAuthorization,
  protectedResourceMetadata,
  registerClient,
  requestOrigin,
  tokenRequest,
  type OAuthResult,
} from "./_oauth.js";

// One function for every OAuth endpoint (AI-890), so the deployment stays
// within Vercel's function count. vercel.json rewrites each public path here
// with ?op=; a direct /api/oauth/<op> or /.well-known/... path (local runs and
// tests) resolves the same way.
//
//   GET  /.well-known/oauth-protected-resource[/api/mcp]  op=prm       RFC 9728
//   GET  /.well-known/oauth-authorization-server          op=as        RFC 8414
//   POST /api/oauth/register                             op=register  RFC 7591 (JSON)
//   POST /api/oauth/token                                op=token     form-urlencoded
//   GET  /api/oauth/describe?<authorize params>          op=describe  SPA consent screen
//   POST /api/oauth/approve {access_token, params}       op=approve   SPA consent screen

type VercelRequest = IncomingMessage & { body?: unknown };

function opOf(req: VercelRequest): { op: string | null; url: URL } {
  const url = new URL(req.url ?? "/", "http://localhost");
  const fromQuery = url.searchParams.get("op");
  if (fromQuery) return { op: fromQuery, url };
  const path = url.pathname;
  if (path.startsWith("/.well-known/oauth-protected-resource")) return { op: "prm", url };
  if (path.startsWith("/.well-known/oauth-authorization-server")) return { op: "as", url };
  const m = /^\/api\/oauth\/([a-z]+)\/?$/.exec(path);
  return { op: m?.[1] ?? null, url };
}

/** Vercel parses JSON and form bodies onto req.body; tolerate a raw string too. */
function bodyObject(req: VercelRequest): Record<string, unknown> | null {
  const body = req.body;
  if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  if (typeof body === "string" && body.length) {
    const type = String(req.headers["content-type"] ?? "");
    if (type.includes("application/json")) {
      try {
        const parsed: unknown = JSON.parse(body);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
    return Object.fromEntries(new URLSearchParams(body));
  }
  return null;
}

function stringFields(obj: Record<string, unknown> | null): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(obj ?? {})) if (typeof v === "string") out[k] = v;
  return out;
}

function send(res: ServerResponse, result: OAuthResult, cors: boolean): void {
  res.statusCode = result.status;
  res.setHeader("Content-Type", "application/json");
  if (cors) res.setHeader("Access-Control-Allow-Origin", "*");
  for (const [k, v] of Object.entries(result.headers ?? {})) res.setHeader(k, v);
  res.end(JSON.stringify(result.body));
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.statusCode = 405;
  res.setHeader("Allow", allow);
  res.end();
}

function serviceClient() {
  return createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false },
  });
}

// The endpoints a browser-based MCP client (such as the MCP Inspector) calls
// cross-origin. None of them read cookies, so a wildcard origin is safe.
const PUBLIC_OPS = new Set(["prm", "as", "register", "token"]);

export default async function handler(req: VercelRequest, res: ServerResponse): Promise<void> {
  const { op, url } = opOf(req);
  const cors = op !== null && PUBLIC_OPS.has(op);

  if (req.method === "OPTIONS" && cors) {
    res.statusCode = 204;
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, MCP-Protocol-Version");
    res.setHeader("Access-Control-Max-Age", "86400");
    res.end();
    return;
  }

  const origin = requestOrigin(req.headers);

  try {
    switch (op) {
      case "prm":
      case "as": {
        if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed(res, "GET");
        const body = op === "prm" ? protectedResourceMetadata(origin) : authorizationServerMetadata(origin);
        return send(res, { status: 200, body, headers: { "Cache-Control": "public, max-age=300" } }, true);
      }
      case "register": {
        if (req.method !== "POST") return methodNotAllowed(res, "POST");
        return send(res, await registerClient(bodyObject(req), serviceClient()), true);
      }
      case "token": {
        if (req.method !== "POST") return methodNotAllowed(res, "POST");
        return send(res, await tokenRequest(stringFields(bodyObject(req)), serviceClient()), true);
      }
      case "describe": {
        if (req.method !== "GET") return methodNotAllowed(res, "GET");
        const params = Object.fromEntries([...url.searchParams].filter(([k]) => k !== "op"));
        return send(res, await describeAuthorization(params, origin, serviceClient()), false);
      }
      case "approve": {
        if (req.method !== "POST") return methodNotAllowed(res, "POST");
        const body = bodyObject(req);
        const accessToken = typeof body?.access_token === "string" ? body.access_token : "";
        const params = stringFields(body?.params && typeof body.params === "object" ? (body.params as Record<string, unknown>) : null);
        // Two clients: verifyOtp in the mint swaps authClient's ambient session
        // (see MintDeps in mcp-login.ts), which must never reach the service-role writes.
        return send(
          res,
          await approveAuthorization({ accessToken, params }, origin, { client: serviceClient(), authClient: serviceClient() }),
          false,
        );
      }
      default:
        res.statusCode = 404;
        res.end();
    }
  } catch (err) {
    console.error(`oauth ${op} failed`, err);
    send(res, { status: 500, body: { error: "server_error", error_description: "Unexpected error." } }, cors);
  }
}
