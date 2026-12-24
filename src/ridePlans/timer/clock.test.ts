import { describe, expect, test } from "vitest";
import {
  IDLE,
  back,
  elapsedMs,
  formatClock,
  pause,
  reset,
  resume,
  settle,
  skip,
  start,
  stepIndexAt,
  totalMs,
  view,
  type ClockState,
} from "./clock.js";
import { longSteps, zone4Steps } from "./testSteps.js";

const T0 = 1_766_570_400_000; // an arbitrary wall-clock origin
const s = (sec: number) => sec * 1000;
const z4 = zone4Steps();
const long = longSteps();

test("the example step lists have the shapes the tests assume", () => {
  expect(z4).toHaveLength(19);
  expect(totalMs(z4)).toBe(s(3600));
  expect(z4[5]).toMatchObject({ start_s: 660, duration_s: 300, label: "Effort 1 of 7" });
  expect(z4[17]).toMatchObject({ start_s: 3180, label: "Effort 7 of 7" });
  expect(z4[18]).toMatchObject({ start_s: 3480, name: "Cooldown" });
  expect(long).toHaveLength(6);
  expect(totalMs(long)).toBe(s(10800));
  expect(totalMs([])).toBe(0);
});

describe("transitions", () => {
  test("idle view: step 0, nothing elapsed, full remaining", () => {
    const v = view(IDLE, z4, T0);
    expect(v).toMatchObject({ status: "idle", stepIndex: 0, elapsed_s: 0, stepRemaining_s: 120, rideRemaining_s: 3600, progress: 0 });
    expect(v.step).toBe(z4[0]);
    expect(v.next).toBe(z4[1]);
  });

  test("start anchors to now; elapsed follows the wall clock", () => {
    const r = start(IDLE, T0);
    expect(r).toEqual({ status: "running", anchorMs: T0, pausedElapsedMs: null });
    expect(elapsedMs(r, T0 + 1234)).toBe(1234);
    expect(view(r, z4, T0 + s(130))).toMatchObject({ stepIndex: 1, elapsed_s: 130, stepRemaining_s: 290, rideRemaining_s: 3470 });
    // starting again while running changes nothing
    expect(start(r, T0 + 5)).toBe(r);
  });

  test("pause freezes elapsed; resume continues from it", () => {
    const r = start(IDLE, T0);
    const p = pause(r, T0 + s(100));
    expect(p).toEqual({ status: "paused", anchorMs: null, pausedElapsedMs: s(100) });
    // a long wait while paused changes nothing
    expect(view(p, z4, T0 + s(5000))).toMatchObject({ status: "paused", elapsed_s: 100, stepRemaining_s: 20 });
    const r2 = resume(p, T0 + s(5000));
    expect(r2).toEqual({ status: "running", anchorMs: T0 + s(4900), pausedElapsedMs: null });
    expect(view(r2, z4, T0 + s(5010)).elapsed_s).toBe(110);
    // no-ops in the wrong status
    expect(pause(p, T0)).toBe(p);
    expect(resume(r, T0)).toBe(r);
    expect(pause(IDLE, T0)).toBe(IDLE);
    expect(resume(IDLE, T0)).toBe(IDLE);
  });

  test("remaining seconds round up: 5:00 at the start of a 300 s effort", () => {
    const r = start(IDLE, T0);
    const atEffort = view(r, z4, T0 + s(660));
    expect(atEffort).toMatchObject({ stepIndex: 5, stepRemaining_s: 300 });
    expect(formatClock(atEffort.stepRemaining_s)).toBe("5:00");
    expect(view(r, z4, T0 + s(660) + 1).stepRemaining_s).toBe(300);
    expect(view(r, z4, T0 + s(660) + 999).stepRemaining_s).toBe(300);
    expect(view(r, z4, T0 + s(661)).stepRemaining_s).toBe(299);
    expect(view(r, z4, T0 + s(660) + 500).elapsed_s).toBe(660);
  });

  test("skip while running jumps to the next step and keeps running", () => {
    const r = start(IDLE, T0);
    const k = skip(r, z4, T0 + s(30));
    expect(k.status).toBe("running");
    expect(view(k, z4, T0 + s(30))).toMatchObject({ stepIndex: 1, elapsed_s: 120, stepRemaining_s: 300 });
    expect(view(k, z4, T0 + s(40)).elapsed_s).toBe(130);
  });

  test("skip while paused jumps and stays paused", () => {
    const p = pause(start(IDLE, T0), T0 + s(700)); // effort 1
    const k = skip(p, z4, T0 + s(9999));
    expect(k).toEqual({ status: "paused", anchorMs: null, pausedElapsedMs: s(960) });
    expect(view(k, z4, T0 + s(99999))).toMatchObject({ status: "paused", stepIndex: 6, stepRemaining_s: 120 });
    expect(view(k, z4, T0).step?.label).toBe("Rest 1 of 6");
  });

  test("skipping the last step finishes", () => {
    const p = pause(start(IDLE, T0), T0 + s(3500)); // cooldown
    const f = skip(p, z4, T0 + s(3500));
    expect(f).toEqual({ status: "finished", anchorMs: null, pausedElapsedMs: s(3600) });
    expect(view(f, z4, T0 + s(3500))).toMatchObject({ status: "finished", stepIndex: 18, stepRemaining_s: 0, rideRemaining_s: 0, progress: 1, next: null });
    // a running clock too
    expect(skip(start(IDLE, T0), z4, T0 + s(3590)).status).toBe("finished");
    // skip does nothing when idle or finished
    expect(skip(IDLE, z4, T0)).toBe(IDLE);
    expect(skip(f, z4, T0)).toBe(f);
  });

  test("back more than 3 s into a step restarts that step", () => {
    const r = start(IDLE, T0);
    const b = back(r, z4, T0 + s(664)); // 4 s into effort 1
    expect(b.status).toBe("running");
    expect(view(b, z4, T0 + s(664))).toMatchObject({ stepIndex: 5, elapsed_s: 660, stepRemaining_s: 300 });
  });

  test("back within 3 s of a step's start goes to the previous step", () => {
    const r = start(IDLE, T0);
    expect(view(back(r, z4, T0 + s(663)), z4, T0 + s(663))).toMatchObject({ stepIndex: 4, elapsed_s: 600 });
    expect(view(back(r, z4, T0 + s(660)), z4, T0 + s(660))).toMatchObject({ stepIndex: 4, elapsed_s: 600 });
    // the first step restarts rather than going anywhere before it
    expect(view(back(r, z4, T0 + s(2)), z4, T0 + s(2))).toMatchObject({ stepIndex: 0, elapsed_s: 0 });
  });

  test("back while paused moves and stays paused", () => {
    const p = pause(start(IDLE, T0), T0 + s(1000)); // rest 1, 40 s in
    const b = back(p, z4, T0 + s(2000));
    expect(b).toEqual({ status: "paused", anchorMs: null, pausedElapsedMs: s(960) });
    const b2 = back(b, z4, T0 + s(2000)); // 0 s into rest 1: previous step
    expect(b2).toEqual({ status: "paused", anchorMs: null, pausedElapsedMs: s(660) });
  });

  test("back from finished returns, paused, to the start of the last step", () => {
    const f = skip(pause(start(IDLE, T0), T0 + s(3500)), z4, T0 + s(3500));
    expect(back(f, z4, T0)).toEqual({ status: "paused", anchorMs: null, pausedElapsedMs: s(3480) });
    expect(back(IDLE, z4, T0)).toBe(IDLE);
    expect(back(start(IDLE, T0), [], T0).status).toBe("running");
  });

  test("reset goes back to idle from any state", () => {
    expect(reset()).toEqual(IDLE);
    const v = view(reset(), z4, T0 + s(100));
    expect(v).toMatchObject({ status: "idle", elapsed_s: 0, stepIndex: 0 });
  });

  test("start from finished begins a new ride", () => {
    const f = skip(pause(start(IDLE, T0), T0 + s(3500)), z4, T0);
    expect(start(f, T0 + s(4000))).toEqual({ status: "running", anchorMs: T0 + s(4000), pausedElapsedMs: null });
  });
});

describe("wall clock", () => {
  test("a simulated screen lock (a large jump in now) lands in the right step", () => {
    const r = start(IDLE, T0);
    expect(view(r, long, T0 + s(10))).toMatchObject({ stepIndex: 0, stepRemaining_s: 2990 });
    // the phone is locked for 55 min with no ticks at all
    const v = view(r, long, T0 + s(10) + s(3300));
    expect(v).toMatchObject({ status: "running", stepIndex: 1, elapsed_s: 3310, stepRemaining_s: 290, rideRemaining_s: 7490 });
    expect(v.step?.label).toBe("Tempo 1 of 3");
    expect(v.next?.label).toBe("Endurance 2 of 3");
    expect(v.progress).toBeCloseTo(3310 / 10800, 10);
  });

  test("a jump past the end reads finished, and settle turns it into a finished state", () => {
    const r = start(IDLE, T0);
    const v = view(r, long, T0 + s(20000));
    expect(v).toMatchObject({ status: "finished", stepIndex: 5, elapsed_s: 10800, stepRemaining_s: 0, rideRemaining_s: 0, progress: 1, next: null });
    const f = settle(r, long, T0 + s(20000));
    expect(f).toEqual({ status: "finished", anchorMs: null, pausedElapsedMs: s(10800) });
    expect(view(f, long, T0 + s(99999))).toMatchObject({ status: "finished", elapsed_s: 10800 });
  });

  test("reaching the total exactly finishes", () => {
    const r = start(IDLE, T0);
    expect(view(r, long, T0 + s(10800) - 1)).toMatchObject({ status: "running", stepRemaining_s: 1, rideRemaining_s: 1 });
    expect(view(r, long, T0 + s(10800)).status).toBe("finished");
    expect(settle(r, long, T0 + s(10800) - 1)).toBe(r);
    expect(settle(IDLE, long, T0)).toBe(IDLE);
  });

  test("now before the anchor (clock moved back) reads as 0, not negative", () => {
    const r = start(IDLE, T0);
    expect(view(r, z4, T0 - 5000)).toMatchObject({ elapsed_s: 0, stepIndex: 0, rideRemaining_s: 3600 });
  });

  test("no steps: an empty view", () => {
    expect(stepIndexAt([], 0)).toBe(-1);
    expect(view(IDLE, [], T0)).toMatchObject({ stepIndex: -1, step: null, next: null, progress: 0, status: "idle" });
    expect(view(start(IDLE, T0), [], T0)).toMatchObject({ status: "finished", progress: 1, rideRemaining_s: 0 });
  });

  test("a paused state restored as JSON keeps reading the same", () => {
    const p: ClockState = JSON.parse(JSON.stringify(pause(start(IDLE, T0), T0 + s(42))));
    expect(view(p, z4, Date.now()).elapsed_s).toBe(42);
  });
});

describe("formatClock", () => {
  test.each([
    [0, "0:00"],
    [5, "0:05"],
    [300, "5:00"],
    [3599, "59:59"],
    [3600, "1:00:00"],
    [3661, "1:01:01"],
    [10800, "3:00:00"],
    [59.9, "0:59"],
    [-3, "0:00"],
    [Number.NaN, "0:00"],
  ])("%s s reads %s", (sec, out) => {
    expect(formatClock(sec)).toBe(out);
  });
});
