/**
 * Persists the ride timer's clock across reloads (AI-896). One entry per plan, under
 * `ridePlanTimer:<planId>`, holding the clock state and the plan version it was started on.
 * Written on every state change (not every tick) and cleared on reset. Every access is guarded:
 * `localStorage` can be missing or throw (private mode, quota, disabled storage).
 */
import type { ClockState, ClockStatus } from "./clock.js";

export interface SavedTimer {
  version: number;
  state: ClockState;
}

export const storageKey = (planId: string) => `ridePlanTimer:${planId}`;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const STATUSES: readonly ClockStatus[] = ["idle", "running", "paused", "finished"];
const numOrNull = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isFinite(v));

function parseState(v: unknown): ClockState | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!STATUSES.includes(o.status as ClockStatus) || !numOrNull(o.anchorMs) || !numOrNull(o.pausedElapsedMs)) return null;
  const state: ClockState = { status: o.status as ClockStatus, anchorMs: o.anchorMs, pausedElapsedMs: o.pausedElapsedMs };
  if (state.status === "running" && state.anchorMs === null) return null;
  if ((state.status === "paused" || state.status === "finished") && state.pausedElapsedMs === null) return null;
  return state;
}

/** The saved entry for the plan, whatever its version; null when absent, unreadable or corrupt. */
export function readSavedTimer(planId: string): SavedTimer | null {
  try {
    const raw = storage()?.getItem(storageKey(planId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const { version } = parsed;
    if (typeof version !== "number" || !Number.isInteger(version)) return null;
    const state = parseState(parsed.state);
    return state ? { version, state } : null;
  } catch {
    return null;
  }
}

/**
 * The saved clock state, only when it was started on `version`. A different version returns
 * null; the screen reads `readSavedTimer` to find the version a ride in progress pinned.
 */
export function restoreTimer(planId: string, version: number): ClockState | null {
  const saved = readSavedTimer(planId);
  return saved && saved.version === version ? saved.state : null;
}

/** Saves the state (an idle state clears the entry instead). Returns false when storage failed. */
export function saveTimer(planId: string, version: number, state: ClockState): boolean {
  if (state.status === "idle") return clearTimer(planId);
  try {
    const s = storage();
    if (!s) return false;
    const entry: SavedTimer = { version, state: { status: state.status, anchorMs: state.anchorMs, pausedElapsedMs: state.pausedElapsedMs } };
    s.setItem(storageKey(planId), JSON.stringify(entry));
    return true;
  } catch {
    return false;
  }
}

export function clearTimer(planId: string): boolean {
  try {
    const s = storage();
    if (!s) return false;
    s.removeItem(storageKey(planId));
    return true;
  } catch {
    return false;
  }
}
