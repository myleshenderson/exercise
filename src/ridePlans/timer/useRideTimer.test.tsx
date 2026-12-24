import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { restoreTimer, saveTimer } from "./storage.js";
import { longSteps, zone4Steps } from "./testSteps.js";
import { useRideTimer, type UseRideTimerOptions } from "./useRideTimer.js";

const T0 = 1_766_570_400_000;
const z4 = zone4Steps();
const long = longSteps();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

const setup = (opts: UseRideTimerOptions = { planId: "p1", version: 2, steps: z4 }) =>
  renderHook((o: UseRideTimerOptions) => useRideTimer(o), { initialProps: opts });

test("starts idle, ticks every 250 ms while running, and saves only on state changes", () => {
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  const { result } = setup();
  expect(result.current).toMatchObject({ status: "idle", stepIndex: 0, stepRemaining_s: 120, rideRemaining_s: 3600 });

  act(() => result.current.actions.start());
  expect(result.current.status).toBe("running");
  expect(setItem).toHaveBeenCalledTimes(1);
  expect(restoreTimer("p1", 2)).toEqual({ status: "running", anchorMs: T0, pausedElapsedMs: null });

  act(() => vi.advanceTimersByTime(250));
  expect(result.current.elapsed_s).toBe(0);
  act(() => vi.advanceTimersByTime(10_000));
  expect(result.current).toMatchObject({ elapsed_s: 10, stepRemaining_s: 110 });
  expect(setItem).toHaveBeenCalledTimes(1); // ticks do not write

  act(() => result.current.actions.pause());
  expect(result.current.status).toBe("paused");
  expect(setItem).toHaveBeenCalledTimes(2);
  act(() => vi.advanceTimersByTime(60_000));
  expect(result.current.elapsed_s).toBe(10);

  act(() => result.current.actions.resume());
  act(() => vi.advanceTimersByTime(5_000));
  expect(result.current.elapsed_s).toBe(15);
  expect(setItem).toHaveBeenCalledTimes(3);
});

test("skip and back while paused stay paused and are saved", () => {
  const { result } = setup();
  act(() => result.current.actions.start());
  act(() => vi.advanceTimersByTime(30_000));
  act(() => result.current.actions.pause());
  act(() => result.current.actions.skip());
  expect(result.current).toMatchObject({ status: "paused", stepIndex: 1, elapsed_s: 120 });
  expect(restoreTimer("p1", 2)).toEqual({ status: "paused", anchorMs: null, pausedElapsedMs: 120_000 });
  act(() => result.current.actions.back());
  expect(result.current).toMatchObject({ status: "paused", stepIndex: 0, elapsed_s: 0 });
});

test("reset clears the saved entry", () => {
  const { result } = setup();
  act(() => result.current.actions.start());
  expect(localStorage.getItem("ridePlanTimer:p1")).not.toBeNull();
  act(() => result.current.actions.reset());
  expect(result.current.status).toBe("idle");
  expect(localStorage.getItem("ridePlanTimer:p1")).toBeNull();
});

test("recomputes on visibilitychange after a lock, then finishes and saves finished", () => {
  const { result } = setup({ planId: "p1", version: 1, steps: long });
  act(() => result.current.actions.start());
  // the tab sleeps: the clock moves 55 min, no interval fires
  vi.setSystemTime(T0 + 3_300_000);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(result.current).toMatchObject({ status: "running", stepIndex: 1, elapsed_s: 3300, stepRemaining_s: 300 });

  vi.setSystemTime(T0 + 20_000_000);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(result.current).toMatchObject({ status: "finished", rideRemaining_s: 0, progress: 1 });
  expect(result.current.state.status).toBe("finished");
  expect(restoreTimer("p1", 1)).toEqual({ status: "finished", anchorMs: null, pausedElapsedMs: 10_800_000 });
  act(() => vi.advanceTimersByTime(5_000));
  expect(result.current).toMatchObject({ status: "finished", elapsed_s: 10_800 });
});

test("restores a saved clock for the same version after a reload", () => {
  saveTimer("p1", 2, { status: "running", anchorMs: T0 - 700_000, pausedElapsedMs: null });
  const { result } = setup();
  expect(result.current).toMatchObject({ status: "running", stepIndex: 5, elapsed_s: 700 });
  expect(result.current.step?.label).toBe("Effort 1 of 7");
});

test("a saved clock for another version is not restored, nor overwritten until the rider acts", () => {
  saveTimer("p1", 1, { status: "paused", anchorMs: null, pausedElapsedMs: 500_000 });
  const { result } = setup();
  expect(result.current.status).toBe("idle");
  expect(restoreTimer("p1", 1)).not.toBeNull();
});

test("switching plan or version loads that one's saved clock", () => {
  saveTimer("p2", 1, { status: "paused", anchorMs: null, pausedElapsedMs: 42_000 });
  const { result, rerender } = setup();
  act(() => result.current.actions.start());
  rerender({ planId: "p2", version: 1, steps: z4 });
  expect(result.current).toMatchObject({ status: "paused", elapsed_s: 42 });
  rerender({ planId: "p1", version: 2, steps: z4 });
  expect(result.current.status).toBe("running");
});

test("actions in the wrong status do not write", () => {
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  const { result } = setup();
  act(() => result.current.actions.pause());
  act(() => result.current.actions.resume());
  act(() => result.current.actions.skip());
  act(() => result.current.actions.back());
  expect(result.current.status).toBe("idle");
  expect(setItem).not.toHaveBeenCalled();
});
