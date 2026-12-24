import { describe, expect, test } from "vitest";
import manifest from "../../starkeep.manifest.json";
import { describeRideDaysContract } from "./rideDaysContract";
import { createStarkeepDataLayer, fromSessionRow } from "./starkeep";
import { createFakeTransport, type FakeTable } from "./starkeep/fakeTransport";

// Ride days (AI-898) on Starkeep over the strict fake row API, whose schema is
// the real manifest (an undeclared column fails the test): rideDaysContract.ts,
// plus the row mapping.
const TABLES = manifest.infraRequirements.appSpecificSyncable.tables as FakeTable[];

describeRideDaysContract("Starkeep fake row API", () => createStarkeepDataLayer(createFakeTransport(TABLES).transport));

describe("Starkeep ride day rows", () => {
  const base = { id: "s-1", workout_day_id: "d-1", performed_on: "2026-12-24", created_at: "2026-12-24T10:00:00.000Z" };

  test("a session row maps its ride columns", () => {
    expect(
      fromSessionRow({ ...base, ride_plan_id: "p-1", ride_plan_version: 2, completed_at: "2026-12-24T11:00:00.000Z" }),
    ).toEqual({
      id: "s-1",
      workoutDayId: "d-1",
      performedOn: "2026-12-24",
      ridePlanId: "p-1",
      ridePlanVersion: 2,
      completedAt: "2026-12-24T11:00:00.000Z",
    });
  });

  test("a row written before the ride columns existed reads them as null", () => {
    expect(fromSessionRow(base)).toEqual({
      id: "s-1",
      workoutDayId: "d-1",
      performedOn: "2026-12-24",
      ridePlanId: null,
      ridePlanVersion: null,
      completedAt: null,
    });
  });

  test("completeRideSession writes the ride columns as the manifest declares them", async () => {
    const fake = createFakeTransport(TABLES);
    const db = createStarkeepDataLayer(fake.transport);
    const day = await db.createDay("Ride");
    const plan = await db.createRidePlan({ name: "Zone 4", definition: { blocks: [] }, change: "create" });
    await db.setDayRidePlan(day.id, plan.planId);
    const s = await db.completeRideSession({ workoutDayId: day.id, ridePlanId: plan.planId, ridePlanVersion: 1, date: "2026-12-24" });
    expect(fake.tables.workout_days.find((r) => r.id === day.id)).toMatchObject({ ride_plan_id: plan.planId });
    expect(fake.tables.sessions.find((r) => r.id === s.id)).toMatchObject({
      workout_day_id: day.id,
      performed_on: "2026-12-24",
      ride_plan_id: plan.planId,
      ride_plan_version: 1,
      completed_at: s.completedAt,
    });
    const columns = (name: string) => TABLES.find((t) => t.name === name)!.columns.map((c) => [c.name, c.type, c.notNull ?? false]);
    expect(columns("workout_days")).toContainEqual(["ride_plan_id", "text", false]);
    expect(columns("sessions")).toEqual(
      expect.arrayContaining([
        ["ride_plan_id", "text", false],
        ["ride_plan_version", "integer", false],
        ["completed_at", "timestamp", false],
      ]),
    );
  });
});
