import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import App from "./App";

test("renders home route", () => {
  render(<MemoryRouter initialEntries={["/"]}><App /></MemoryRouter>);
  expect(screen.getAllByText("Home")[0]).toBeInTheDocument();
});

test("/sign-in sends an already-usable app to the Home screen", async () => {
  // The cloud redirects a signed-out browser here; once a session exists (or the
  // backend needs none) the path should not strand the person on an empty shell.
  render(<MemoryRouter initialEntries={["/sign-in"]}><App /></MemoryRouter>);
  await waitFor(() => expect(screen.getByText("Leg Day")).toBeInTheDocument());
});

test.each([
  ["/stats", "My Stats", "stats-cycling"],
  ["/training", "Training", "training"],
  ["/power", "Power curve", "power"],
])("%s shows the empty state once loaded on an account without rides", async (path, heading, ready) => {
  const { container } = render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
  expect(screen.getByRole("heading", { level: 1, name: heading })).toBeInTheDocument();
  await waitFor(() => expect(container.querySelector(`[data-ready="${ready}"]`)).not.toBeNull());
  expect(screen.getByText(/No rides yet\. The sync fills this in; see/)).toBeInTheDocument();
});

test.each([
  ["/weight", "Weight", "weight"],
  ["/settings", "Settings", "settings"],
])("%s loads on an account without rides", async (path, heading, ready) => {
  const { container } = render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
  expect(screen.getByRole("heading", { level: 1, name: heading })).toBeInTheDocument();
  await waitFor(() => expect(container.querySelector(`[data-ready="${ready}"]`)).not.toBeNull());
});

test("/activities renders the feed and an unknown /activities/:id the not-found state", async () => {
  const feed = render(<MemoryRouter initialEntries={["/activities"]}><App /></MemoryRouter>);
  expect(screen.getByRole("heading", { level: 1, name: "Activities" })).toBeInTheDocument();
  await waitFor(() => expect(feed.container.querySelector('[data-ready="activities"]')).not.toBeNull());
  feed.unmount();
  const detail = render(<MemoryRouter initialEntries={["/activities/some-id"]}><App /></MemoryRouter>);
  await waitFor(() => expect(detail.container.querySelector('[data-ready="activity"]')).not.toBeNull());
  expect(screen.getByRole("heading", { level: 1, name: "Activity not found" })).toBeInTheDocument();
});

test("/stats?tab=strength opens the Strength tab", async () => {
  const { container } = render(<MemoryRouter initialEntries={["/stats?tab=strength"]}><App /></MemoryRouter>);
  expect(screen.getByRole("heading", { level: 1, name: "My Stats" })).toBeInTheDocument();
  await waitFor(() => expect(container.querySelector('[data-ready="stats-strength"]')).not.toBeNull());
});

test("bottom nav has six links with Activities and Stats between Workouts and MCP", () => {
  render(<MemoryRouter initialEntries={["/"]}><App /></MemoryRouter>);
  const links = Array.from(document.querySelectorAll("nav a")).map((a) => [a.textContent, a.getAttribute("href")]);
  expect(links).toEqual([
    ["Home", "/"],
    ["Schedule", "/days"],
    ["Workouts", "/workouts"],
    ["Activities", "/activities"],
    ["Stats", "/stats"],
    ["MCP", "/mcp-login"],
  ]);
});

test("the empty state and the My Stats gear both link to Settings", async () => {
  render(<MemoryRouter initialEntries={["/stats"]}><App /></MemoryRouter>);
  await waitFor(() => expect(screen.getAllByRole("link", { name: "Settings" })).toHaveLength(2));
  expect(screen.getAllByRole("link", { name: "Settings" }).map((a) => a.getAttribute("href"))).toEqual(["/settings", "/settings"]);
});

test("/plans shows the ride plan library and /plans/:planId the full-screen timer", async () => {
  const lib = render(<MemoryRouter initialEntries={["/plans"]}><App /></MemoryRouter>);
  expect(screen.getByRole("heading", { level: 1, name: "Ride plans" })).toBeInTheDocument();
  await waitFor(() => expect(lib.container.querySelector('[data-ready="ride-plans"]')).not.toBeNull());
  lib.unmount();
  const timer = render(<MemoryRouter initialEntries={["/plans/some-id"]}><App /></MemoryRouter>);
  await waitFor(() => expect(timer.container.querySelector('[data-ready="ride-plan-timer"]')).not.toBeNull());
  expect(screen.getByRole("heading", { level: 1, name: "Ride plan not found" })).toBeInTheDocument();
});

test("the Activities feed links to the ride plans", async () => {
  render(<MemoryRouter initialEntries={["/activities"]}><App /></MemoryRouter>);
  expect(screen.getByRole("link", { name: "Ride plans →" })).toHaveAttribute("href", "/plans");
});
