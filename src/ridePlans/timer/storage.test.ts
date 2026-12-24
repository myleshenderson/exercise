import { afterEach, expect, test, vi } from "vitest";
import { IDLE, pause, start } from "./clock.js";
import { clearTimer, readSavedTimer, restoreTimer, saveTimer, storageKey } from "./storage.js";

const T0 = 1_766_570_400_000;

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

test("saves under ridePlanTimer:<planId> with the version, and restores for the same version", () => {
  const running = start(IDLE, T0);
  expect(saveTimer("plan-1", 3, running)).toBe(true);
  expect(storageKey("plan-1")).toBe("ridePlanTimer:plan-1");
  expect(JSON.parse(localStorage.getItem("ridePlanTimer:plan-1")!)).toEqual({ version: 3, state: running });
  expect(restoreTimer("plan-1", 3)).toEqual(running);
  expect(restoreTimer("plan-2", 3)).toBeNull();
});

test("a version mismatch restores nothing, but the saved version stays readable", () => {
  const paused = pause(start(IDLE, T0), T0 + 90_000);
  saveTimer("plan-1", 3, paused);
  expect(restoreTimer("plan-1", 4)).toBeNull();
  expect(readSavedTimer("plan-1")).toEqual({ version: 3, state: paused });
  // reading does not delete the entry
  expect(restoreTimer("plan-1", 3)).toEqual(paused);
});

test("clear removes the entry; saving an idle state clears it", () => {
  saveTimer("plan-1", 1, start(IDLE, T0));
  expect(clearTimer("plan-1")).toBe(true);
  expect(readSavedTimer("plan-1")).toBeNull();
  saveTimer("plan-1", 1, start(IDLE, T0));
  saveTimer("plan-1", 1, IDLE);
  expect(localStorage.getItem("ridePlanTimer:plan-1")).toBeNull();
});

test.each([
  ["not JSON", "{oops"],
  ["null", "null"],
  ["no version", JSON.stringify({ state: { status: "idle", anchorMs: null, pausedElapsedMs: null } })],
  ["fractional version", JSON.stringify({ version: 1.5, state: { status: "idle", anchorMs: null, pausedElapsedMs: null } })],
  ["bad status", JSON.stringify({ version: 1, state: { status: "zooming", anchorMs: 1, pausedElapsedMs: null } })],
  ["running without anchor", JSON.stringify({ version: 1, state: { status: "running", anchorMs: null, pausedElapsedMs: null } })],
  ["paused without elapsed", JSON.stringify({ version: 1, state: { status: "paused", anchorMs: null, pausedElapsedMs: null } })],
  ["string anchor", JSON.stringify({ version: 1, state: { status: "running", anchorMs: "1", pausedElapsedMs: null } })],
  ["no state", JSON.stringify({ version: 1 })],
])("a corrupt entry (%s) reads as null", (_name, raw) => {
  localStorage.setItem("ridePlanTimer:p", raw);
  expect(readSavedTimer("p")).toBeNull();
  expect(restoreTimer("p", 1)).toBeNull();
});

test("stays safe when localStorage throws (private mode)", () => {
  const boom = () => {
    throw new DOMException("denied", "SecurityError");
  };
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(boom);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(boom);
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(boom);
  expect(saveTimer("p", 1, start(IDLE, T0))).toBe(false);
  expect(restoreTimer("p", 1)).toBeNull();
  expect(readSavedTimer("p")).toBeNull();
  expect(clearTimer("p")).toBe(false);
});

test("stays safe when localStorage itself is unavailable", () => {
  vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
    throw new DOMException("denied", "SecurityError");
  });
  expect(saveTimer("p", 1, start(IDLE, T0))).toBe(false);
  expect(clearTimer("p")).toBe(false);
  expect(restoreTimer("p", 1)).toBeNull();
});
