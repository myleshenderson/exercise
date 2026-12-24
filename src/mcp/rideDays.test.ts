import { describe, expect, it, vi } from "vitest";
import { DELETED_RIDE_PLAN_NAME, withRidePlanNames, withSessionRides, type SessionRide } from "./rideDays.js";

const PLAN = "a1000000-0000-4000-8000-000000000001";
const GONE = "a1000000-0000-4000-8000-000000000002";

describe("withRidePlanNames", () => {
  it("adds the live plan's name after ride_plan_id, null without a plan, the deleted name otherwise", async () => {
    const list = vi.fn(async () => [{ planId: PLAN.toUpperCase(), name: "Zone 4 intervals" }]);
    const rows = await withRidePlanNames(
      [
        { workout_day_id: "d1", ride_plan_id: PLAN, other: 1 },
        { workout_day_id: "d2", ride_plan_id: GONE },
        { workout_day_id: "d3", ride_plan_id: null },
        { workout_day_id: "d4" },
      ],
      list,
    );
    expect(rows.map((r) => [r.ride_plan_id, r.ride_plan_name])).toEqual([
      [PLAN, "Zone 4 intervals"],
      [GONE, DELETED_RIDE_PLAN_NAME],
      [null, null],
      [null, null],
    ]);
    expect(Object.keys(rows[0]!)).toEqual(["workout_day_id", "ride_plan_id", "other", "ride_plan_name"]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("does not list plans when no day has one", async () => {
    const list = vi.fn(async () => []);
    expect(await withRidePlanNames([{ ride_plan_id: null }], list)).toEqual([{ ride_plan_id: null, ride_plan_name: null }]);
    expect(list).not.toHaveBeenCalled();
  });
});

describe("withSessionRides", () => {
  const ride = { ride_plan_id: PLAN, ride_plan_version: 2, completed_at: "2026-08-25T18:30:00+00:00" };
  const day = { performed_on: "2026-08-25", workout_day_id: "d1", workout_day_name: "Ride" };
  const noSet = { exercise_id: null, exercise_name: null, set_number: null, weight: null, reps: null };

  it("adds the ride columns to a ride session's set rows, leaving other sessions' rows alone", async () => {
    const list = vi.fn(async () => []);
    const rows = await withSessionRides(
      [
        { session_id: "S1", ...day, set_number: 1 },
        { session_id: "S3", ...day, ...noSet },
        { session_id: "s2", ...day, exercise_id: "e1", set_number: 1 },
        { session_id: "s2", ...day, exercise_id: "e1", set_number: 2 },
      ],
      new Map([["S2", ride]]),
      list,
    );
    expect(rows).toEqual([
      { session_id: "S1", ...day, set_number: 1 },
      { session_id: "S3", ...day, ...noSet },
      { session_id: "s2", ...day, exercise_id: "e1", set_number: 1, ...ride },
      { session_id: "s2", ...day, exercise_id: "e1", set_number: 2, ...ride },
    ]);
    // No ride-only session: no plan names are needed.
    expect(list).not.toHaveBeenCalled();
  });

  it("makes a ride-only session's set-less row one entry with the plan's name and no set fields (AI-904)", async () => {
    const list = vi.fn(async () => [{ planId: PLAN, name: "Zone 4 intervals" }]);
    const gone: SessionRide = { ride_plan_id: GONE, ride_plan_version: 1, completed_at: null };
    const rows = await withSessionRides(
      [
        { session_id: "s1", ...day, ...noSet },
        { session_id: "s4", ...day, exercise_id: "e1", set_number: 1 },
        { session_id: "s5", ...day, ...noSet },
      ],
      new Map([
        ["S1", ride],
        ["s5", gone],
      ]),
      list,
    );
    expect(rows).toEqual([
      { session_id: "s1", ...day, ride_plan_id: PLAN, ride_plan_name: "Zone 4 intervals", ride_plan_version: 2, completed_at: ride.completed_at },
      { session_id: "s4", ...day, exercise_id: "e1", set_number: 1 },
      { session_id: "s5", ...day, ride_plan_id: GONE, ride_plan_name: DELETED_RIDE_PLAN_NAME, ride_plan_version: 1, completed_at: null },
    ]);
    expect(Object.keys(rows[0]!)).toEqual([
      "session_id",
      "performed_on",
      "workout_day_id",
      "workout_day_name",
      "ride_plan_id",
      "ride_plan_name",
      "ride_plan_version",
      "completed_at",
    ]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("does not take a row without set_number for a set-less one", async () => {
    const rows = await withSessionRides([{ session_id: "s1", ...day }], new Map([["s1", ride]]), async () => []);
    expect(rows).toEqual([{ session_id: "s1", ...day, ...ride }]);
  });
});
