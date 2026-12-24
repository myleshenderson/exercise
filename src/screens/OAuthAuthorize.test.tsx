import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import OAuthAuthorize from "./OAuthAuthorize";
import { savePendingAuthorize, takePendingAuthorize } from "../auth/oauthPending";

const getSession = vi.fn();
vi.mock("../data/supabaseClient", () => ({
  getSupabase: () => ({ auth: { getSession } }),
}));

const assign = vi.fn();
const replace = vi.fn();
const SEARCH = "?response_type=code&client_id=mcp_1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&state=s";

beforeEach(() => {
  window.history.replaceState(null, "", `/oauth/authorize${SEARCH}`);
  vi.stubGlobal("location", { ...window.location, search: SEARCH, pathname: "/oauth/authorize", origin: window.location.origin, href: window.location.href, assign, replace });
  getSession.mockResolvedValue({ data: { session: { access_token: "browser-at", user: { email: "me@example.com" } } } });
});

afterEach(() => {
  getSession.mockReset();
  assign.mockReset();
  replace.mockReset();
  vi.unstubAllGlobals();
});

const description = {
  client_name: "Claude",
  redirect_host: "claude.ai",
  loopback: false,
  deny_redirect: "https://claude.ai/api/mcp/auth_callback?error=access_denied&state=s",
};

test("shows the client, the account and the redirect host, and on Allow follows the server's redirect", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, json: async () => description })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ redirect: "https://claude.ai/api/mcp/auth_callback?code=c&state=s" }) });
  vi.stubGlobal("fetch", fetchMock);

  render(<OAuthAuthorize />);
  await waitFor(() => expect(screen.getByRole("heading", { name: "Connect Claude" })).toBeInTheDocument());
  expect(screen.getByText("me@example.com")).toBeInTheDocument();
  expect(screen.getByTestId("redirect-host")).toHaveTextContent("claude.ai");
  expect(fetchMock).toHaveBeenCalledWith(`/api/oauth/describe${SEARCH}`);

  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith("https://claude.ai/api/mcp/auth_callback?code=c&state=s"));
  const [, init] = fetchMock.mock.calls[1];
  expect(fetchMock.mock.calls[1][0]).toBe("/api/oauth/approve");
  expect(JSON.parse(init.body)).toEqual({
    access_token: "browser-at",
    params: Object.fromEntries(new URLSearchParams(SEARCH)),
  });
});

test("Deny goes to the server-built access_denied redirect", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => description }));
  render(<OAuthAuthorize />);
  fireEvent.click(await screen.findByRole("button", { name: "Deny" }));
  expect(assign).toHaveBeenCalledWith(description.deny_redirect);
});

test("warns for a loopback redirect", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...description, redirect_host: "localhost:3118", loopback: true }) }));
  render(<OAuthAuthorize />);
  expect(await screen.findByText(/address on your own computer/i)).toBeInTheDocument();
});

test("an invalid request shows the server's message and redirects nowhere", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ ok: false, json: async () => ({ error: "invalid_request", error_description: "redirect_uri is not registered for this app." }) }),
  );
  render(<OAuthAuthorize />);
  expect(await screen.findByText("redirect_uri is not registered for this app.")).toBeInTheDocument();
  expect(assign).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
});

test("an error the client should hear about is sent straight back through the redirect", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ redirect: "https://claude.ai/api/mcp/auth_callback?error=invalid_request" }) }));
  render(<OAuthAuthorize />);
  await waitFor(() => expect(replace).toHaveBeenCalledWith("https://claude.ai/api/mcp/auth_callback?error=invalid_request"));
});

test("a saved authorize URL resumes once, only for this app's authorize page and only while fresh", () => {
  vi.unstubAllGlobals();
  const href = `${window.location.origin}/oauth/authorize${SEARCH}`;
  savePendingAuthorize(href);
  expect(takePendingAuthorize()).toBe(href);
  expect(takePendingAuthorize()).toBeNull();

  savePendingAuthorize(href);
  expect(takePendingAuthorize(Date.now() + 31 * 60 * 1000)).toBeNull();

  savePendingAuthorize("https://evil.example/oauth/authorize?x=1");
  expect(takePendingAuthorize()).toBeNull();
  savePendingAuthorize(`${window.location.origin}/settings`);
  expect(takePendingAuthorize()).toBeNull();
});
