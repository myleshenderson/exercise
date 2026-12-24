import { useEffect, useMemo, useState } from "react";
import type { Step } from "../flatten.js";
import * as clock from "./clock.js";
import type { ClockState, ClockView } from "./clock.js";
import { restoreTimer, saveTimer } from "./storage.js";

export const TICK_MS = 250;

export interface RideTimerActions {
  start(): void;
  pause(): void;
  resume(): void;
  skip(): void;
  back(): void;
  reset(): void;
}

export interface RideTimer extends ClockView {
  state: ClockState;
  actions: RideTimerActions;
}

export interface UseRideTimerOptions {
  planId: string;
  /** The plan version the steps came from; a saved clock is restored only for the same version. */
  version: number;
  steps: readonly Step[];
}

interface Held {
  key: string;
  state: ClockState;
}

const keyOf = (planId: string, version: number) => `${planId}\u0000${version}`;
const load = (planId: string, version: number): Held => ({
  key: keyOf(planId, version),
  state: restoreTimer(planId, version) ?? clock.IDLE,
});

/**
 * Drives the ride clock: restores it from storage for this plan version, re-renders every 250 ms
 * while running and on `visibilitychange`, and saves on every state change (not every tick).
 * Time always comes from `Date.now()`, so a locked screen or a sleeping tab loses nothing.
 */
export function useRideTimer({ planId, version, steps }: UseRideTimerOptions): RideTimer {
  const [held, setHeld] = useState<Held>(() => load(planId, version));
  const [now, setNow] = useState(() => Date.now());

  // A different plan or version: load its own saved clock (state adjusted during render).
  const key = keyOf(planId, version);
  let current = held;
  if (held.key !== key) {
    current = load(planId, version);
    setHeld(current);
  }
  const state = current.state;
  const running = state.status === "running";

  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, [running]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => setNow(Date.now());
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Reaching the end while running becomes a saved `finished` state.
  useEffect(() => {
    const settled = clock.settle(state, steps, now);
    if (settled === state) return;
    saveTimer(planId, version, settled);
    setHeld({ key, state: settled });
  }, [state, steps, now, planId, version, key]);

  const actions = useMemo<RideTimerActions>(() => {
    const apply = (next: (s: ClockState, t: number) => ClockState) => {
      const t = Date.now();
      const s = next(state, t);
      setNow(t);
      if (s === state) return;
      saveTimer(planId, version, s); // an idle state clears the entry
      setHeld({ key, state: s });
    };
    return {
      start: () => apply(clock.start),
      pause: () => apply(clock.pause),
      resume: () => apply(clock.resume),
      skip: () => apply((s, t) => clock.skip(s, steps, t)),
      back: () => apply((s, t) => clock.back(s, steps, t)),
      reset: () => apply(() => clock.reset()),
    };
  }, [state, steps, planId, version, key]);

  const v = useMemo(() => clock.view(state, steps, now), [state, steps, now]);
  return { ...v, state, actions };
}
