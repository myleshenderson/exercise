/**
 * The ride timer's clock (AI-896, epic AI-892). Pure: no React, no I/O; `now` is always passed in
 * (ms since the epoch). Elapsed time is derived from the wall clock (`now - anchorMs` while
 * running), never from counting ticks, so it stays correct after the screen locks or the tab
 * sleeps and the timer is not ticked for minutes.
 */
import type { Step } from "../flatten.js";

export type ClockStatus = "idle" | "running" | "paused" | "finished";

export interface ClockState {
  status: ClockStatus;
  /** Wall-clock ms at which elapsed time was 0. Set only while running. */
  anchorMs: number | null;
  /** Elapsed ms, frozen. Set while paused, and while finished (the ride's total). */
  pausedElapsedMs: number | null;
}

export interface ClockView {
  /** Index of the current step in `steps`; the last step once finished; -1 when there are no steps. */
  stepIndex: number;
  step: Step | null;
  next: Step | null;
  /** Whole seconds elapsed (rounded down), clamped to the ride's total. */
  elapsed_s: number;
  /** Seconds left in the current step, rounded up: 300 at the start of a 300 s step. */
  stepRemaining_s: number;
  /** Seconds left in the ride, rounded up. */
  rideRemaining_s: number;
  /** 0..1 over the whole ride. */
  progress: number;
  status: ClockStatus;
}

/** How far into a step `back` restarts it instead of going to the previous step. */
export const BACK_RESTART_THRESHOLD_MS = 3000;

export const IDLE: ClockState = Object.freeze({ status: "idle", anchorMs: null, pausedElapsedMs: null }) as ClockState;

const stepStartMs = (s: Step) => s.start_s * 1000;
const stepEndMs = (s: Step) => (s.start_s + s.duration_s) * 1000;

export function totalMs(steps: readonly Step[]): number {
  return steps.length === 0 ? 0 : stepEndMs(steps[steps.length - 1]);
}

/** Raw elapsed ms for the state (not clamped to the ride). */
export function elapsedMs(state: ClockState, now: number): number {
  switch (state.status) {
    case "running":
      return Math.max(0, now - (state.anchorMs ?? now));
    case "paused":
    case "finished":
      return Math.max(0, state.pausedElapsedMs ?? 0);
    default:
      return 0;
  }
}

/** The step containing `ms`; the last step when `ms` is at or past the end. -1 for no steps. */
export function stepIndexAt(steps: readonly Step[], ms: number): number {
  if (steps.length === 0) return -1;
  for (let i = 0; i < steps.length; i++) {
    if (ms < stepEndMs(steps[i])) return i;
  }
  return steps.length - 1;
}

const finished = (steps: readonly Step[]): ClockState => ({
  status: "finished",
  anchorMs: null,
  pausedElapsedMs: totalMs(steps),
});

/** Moves a running or paused clock to `targetMs` elapsed, keeping its status. */
function seek(state: ClockState, targetMs: number, now: number): ClockState {
  if (state.status === "running") return { status: "running", anchorMs: now - targetMs, pausedElapsedMs: null };
  return { status: "paused", anchorMs: null, pausedElapsedMs: targetMs };
}

/** Starts from idle (or again from finished) at the start of the ride. Otherwise unchanged. */
export function start(state: ClockState, now: number): ClockState {
  if (state.status !== "idle" && state.status !== "finished") return state;
  return { status: "running", anchorMs: now, pausedElapsedMs: null };
}

export function pause(state: ClockState, now: number): ClockState {
  if (state.status !== "running") return state;
  return { status: "paused", anchorMs: null, pausedElapsedMs: elapsedMs(state, now) };
}

export function resume(state: ClockState, now: number): ClockState {
  if (state.status !== "paused") return state;
  return { status: "running", anchorMs: now - elapsedMs(state, now), pausedElapsedMs: null };
}

/**
 * Jumps to the start of the next step, keeping the clock running or paused. Skipping the last
 * step finishes the ride. No-op when idle or finished.
 */
export function skip(state: ClockState, steps: readonly Step[], now: number): ClockState {
  if (state.status !== "running" && state.status !== "paused") return state;
  const s = settle(state, steps, now);
  if (s.status === "finished") return s;
  const i = stepIndexAt(steps, elapsedMs(s, now));
  if (i < 0 || i >= steps.length - 1) return finished(steps);
  return seek(s, stepStartMs(steps[i + 1]), now);
}

/**
 * More than 3 s into a step: back to the start of that step. Otherwise: back to the start of the
 * previous step (the first step restarts). Keeps the clock running or paused. From finished it
 * returns, paused, to the start of the last step. No-op when idle.
 */
export function back(state: ClockState, steps: readonly Step[], now: number): ClockState {
  if (state.status === "idle" || steps.length === 0) return state;
  const s = settle(state, steps, now);
  const elapsed = Math.min(elapsedMs(s, now), totalMs(steps));
  const base: ClockState = s.status === "finished" ? { ...s, status: "paused" } : s;
  const i = stepIndexAt(steps, elapsed);
  const into = elapsed - stepStartMs(steps[i]);
  const target = into > BACK_RESTART_THRESHOLD_MS ? i : Math.max(0, i - 1);
  return seek(base, stepStartMs(steps[target]), now);
}

export function reset(): ClockState {
  return IDLE;
}

/**
 * Turns a running or paused clock whose elapsed time has reached the ride's total into
 * `finished`. Returns the same object when nothing changes, so callers can compare by identity.
 */
export function settle(state: ClockState, steps: readonly Step[], now: number): ClockState {
  if (state.status !== "running" && state.status !== "paused") return state;
  return elapsedMs(state, now) >= totalMs(steps) ? finished(steps) : state;
}

export function view(state: ClockState, steps: readonly Step[], now: number): ClockView {
  const total = totalMs(steps);
  const raw = elapsedMs(state, now);
  const done = state.status === "finished" || (state.status !== "idle" && raw >= total);
  const elapsed = done ? total : Math.min(raw, total);
  const stepIndex = stepIndexAt(steps, elapsed);
  const step = stepIndex >= 0 ? steps[stepIndex] : null;
  const next = stepIndex >= 0 && stepIndex + 1 < steps.length ? steps[stepIndex + 1] : null;
  const toSeconds = (ms: number) => Math.max(0, Math.ceil(ms / 1000));
  return {
    stepIndex,
    step,
    next,
    elapsed_s: Math.floor(elapsed / 1000),
    stepRemaining_s: done || !step ? 0 : toSeconds(stepEndMs(step) - elapsed),
    rideRemaining_s: done ? 0 : toSeconds(total - elapsed),
    progress: total > 0 ? Math.min(1, elapsed / total) : done ? 1 : 0,
    status: done ? "finished" : state.status,
  };
}

/** `m:ss` under an hour, `h:mm:ss` from 3600 s on. Negative input reads as 0; fractions round down. */
export function formatClock(seconds: number): string {
  const t = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
