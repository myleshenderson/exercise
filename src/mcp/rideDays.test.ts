import { describe, expect, it, vi } from "vitest";
import { DELETED_RIDE_PLAN_NAME, withRidePlanNames, withSessionRides } from "./rideDays.js";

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
  it("adds the ride columns to a ride session's rows only", () => {
    const ride = { ride_plan_id: PLAN, ride_plan_version: 2, completed_at: "2026-08-25T18:30:00+00:00" };
    const rows = withSessionRides(
      [
        { session_id: "S1", set_number: 1 },
        { session_id: "s2", set_number: null },
      ],
      new Map([["S2", ride]]),
    );
    expect(rows).toEqual([
      { session_id: "S1", set_number: 1 },
      { session_id: "s2", set_number: null, ...ride },
    ]);
  });
});
