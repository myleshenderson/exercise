import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMockDataLayer } from "./mock";
import { RidePlanConflictError } from "./DataLayer";
import type { RidePlanVersion } from "../types";

// Ride plan storage on the mock (AI-894): the semantics supabase.ts gets from
// ride_plans, ride_plan_versions and the ride_plan_heads view.

let clock = Date.parse("2026-12-24T10:00:00.000Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock = Date.parse("2026-12-24T10:00:00.000Z");
  vi.setSystemTime(clock);
});
afterEach(() => {
  vi.useRealTimers();
});
/** Moves the clock one second, so each write gets its own created_at. */
const tick = () => vi.setSystemTime((clock += 1000));

const zone4 = { blocks: [{ kind: "steady", minutes: 10, zone: 2 }] };

function setup(ridePlans?: RidePlanVersion[]) {
  return createMockDataLayer({ seed: false, ridePlans });
}

describe("mock ride plans", () => {
  test("createRidePlan stores version 1 and lists it as the head", async () => {
    const db = setup();
    const v1 = await db.createRidePlan({ name: "Zone 4", definition: zone4, change: "create" });
    expect(v1).toEqual({
      planId: v1.planId,
      version: 1,
      name: "Zone 4",
      definition: zone4,
      change: "create",
      createdAt: "2026-12-24T10:00:00.000Z",
      planCreatedAt: "2026-12-24T10:00:00.000Z",
    });
    expect(await db.listRidePlans()).toEqual([v1]);
    expect(await db.getRidePlan(v1.planId)).toEqual(v1);
    expect(await db.getRidePlan(v1.planId, 1)).toEqual(v1);
    expect(await db.listRidePlanVersions(v1.planId)).toEqual([v1]);
  });

  test("versions increase by one; the head is the latest and older versions stay readable", async () => {
    const db = setup();
    const v1 = await db.createRidePlan({ name: "Zone 4", definition: zone4, change: "create" });
    tick();
    const v2 = await db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "Zone 4 v2", definition: { blocks: [] }, change: "edit" });
    tick();
    const v3 = await db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 2, name: "Zone 4", definition: zone4, change: "restore v1" });
    expect([v2.version, v3.version]).toEqual([2, 3]);
    expect(v2.planCreatedAt).toBe(v1.createdAt);
    expect(v3.createdAt).toBe("2026-12-24T10:00:02.000Z");
    expect(await db.getRidePlan(v1.planId)).toEqual(v3);
    expect(await db.getRidePlan(v1.planId, 2)).toEqual(v2);
    expect(await db.getRidePlan(v1.planId, 4)).toBeNull();
    expect((await db.listRidePlanVersions(v1.planId)).map((v) => [v.version, v.change])).toEqual([
      [3, "restore v1"],
      [2, "edit"],
      [1, "create"],
    ]);
    expect(await db.listRidePlans()).toEqual([v3]);
  });

  test("a stale or skipped expectedVersion throws RidePlanConflictError naming the plan and the current version", async () => {
    const db = setup();
    const v1 = await db.createRidePlan({ name: "Zone 4", definition: zone4, change: "create" });
    await db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "Zone 4", definition: zone4, change: "edit" });
    const stale = db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "Lost", definition: zone4, change: "edit" });
    await expect(stale).rejects.toBeInstanceOf(RidePlanConflictError);
    await expect(stale).rejects.toMatchObject({ planId: v1.planId, currentVersion: 2, expectedVersion: 1 });
    await expect(stale).rejects.toThrow(`Ride plan ${v1.planId} is at version 2`);
    await expect(
      db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 5, name: "Gap", definition: zone4, change: "edit" }),
    ).rejects.toMatchObject({ currentVersion: 2, expectedVersion: 5 });
    // Neither conflicting write stored anything.
    expect((await db.listRidePlanVersions(v1.planId)).map((v) => v.version)).toEqual([2, 1]);
  });

  test("a deleted plan is hidden from every read and refuses new versions; its versions are kept", async () => {
    const db = setup();
    const keep = await db.createRidePlan({ name: "Recovery", definition: zone4, change: "create" });
    tick();
    const gone = await db.createRidePlan({ name: "Over-unders", definition: zone4, change: "create" });
    await db.deleteRidePlan(gone.planId);
    await db.deleteRidePlan(gone.planId); // a second delete is not an error
    await db.deleteRidePlan("plan-missing");
    expect(await db.listRidePlans()).toEqual([keep]);
    expect(await db.getRidePlan(gone.planId)).toBeNull();
    expect(await db.getRidePlan(gone.planId, 1)).toBeNull();
    expect(await db.listRidePlanVersions(gone.planId)).toEqual([]);
    await expect(
      db.addRidePlanVersion({ planId: gone.planId, expectedVersion: 1, name: "x", definition: zone4, change: "edit" }),
    ).rejects.toThrow(`Ride plan ${gone.planId} not found`);
    await expect(
      db.addRidePlanVersion({ planId: "plan-missing", expectedVersion: 1, name: "x", definition: zone4, change: "edit" }),
    ).rejects.toThrow("Ride plan plan-missing not found");
    expect(await db.getRidePlan("plan-missing")).toBeNull();
    expect(await db.listRidePlanVersions("plan-missing")).toEqual([]);
  });

  test("a stored version never changes: returned objects and inputs are copies", async () => {
    const db = setup();
    const definition = { blocks: [{ kind: "steady", minutes: 10 }] };
    const v1 = await db.createRidePlan({ name: "Zone 4", definition, change: "create" });
    definition.blocks[0].minutes = 99;
    (v1.definition as typeof definition).blocks.push({ kind: "rest", minutes: 1 });
    v1.name = "Mutated";
    const read = await db.getRidePlan(v1.planId, 1);
    read!.version = 7;
    (read!.definition as typeof definition).blocks.length = 0;
    tick();
    await db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "Zone 4 edited", definition: { blocks: [] }, change: "edit" });
    expect(await db.getRidePlan(v1.planId, 1)).toEqual({
      planId: v1.planId,
      version: 1,
      name: "Zone 4",
      definition: { blocks: [{ kind: "steady", minutes: 10 }] },
      change: "create",
      createdAt: "2026-12-24T10:00:00.000Z",
      planCreatedAt: "2026-12-24T10:00:00.000Z",
    });
  });

  test("lists heads newest plan first, whatever their latest version's age", async () => {
    const db = setup();
    const a = await db.createRidePlan({ name: "A", definition: zone4, change: "create" });
    tick();
    const b = await db.createRidePlan({ name: "B", definition: zone4, change: "create" });
    tick();
    const a2 = await db.addRidePlanVersion({ planId: a.planId, expectedVersion: 1, name: "A2", definition: zone4, change: "rename" });
    expect((await db.listRidePlans()).map((v) => [v.name, v.version])).toEqual([
      [b.name, 1],
      [a2.name, 2],
    ]);
  });

  test("refuses what the columns refuse: name length, null definition, non-JSON, bad version numbers", async () => {
    const db = setup();
    await expect(db.createRidePlan({ name: "", definition: zone4, change: "create" })).rejects.toThrow(RangeError);
    await expect(db.createRidePlan({ name: "x".repeat(81), definition: zone4, change: "create" })).rejects.toThrow(RangeError);
    // char_length counts code points: 80 emoji are 80 characters (160 UTF-16 units).
    await expect(db.createRidePlan({ name: "🚴".repeat(80), definition: zone4, change: "create" })).resolves.toMatchObject({ version: 1 });
    await expect(db.createRidePlan({ name: "x", definition: null, change: "create" })).rejects.toThrow("definition is required");
    await expect(db.createRidePlan({ name: "x", definition: () => 1, change: "create" })).rejects.toThrow("not JSON");
    const v1 = await db.createRidePlan({ name: "x", definition: zone4, change: "create" });
    await expect(db.createRidePlan({ name: "x", definition: { note: "a\u0000b" }, change: "create" })).rejects.toThrow("U+0000");
    await expect(db.createRidePlan({ name: "x", definition: { ["a\u0000"]: 1 }, change: "create" })).rejects.toThrow("U+0000");
    // U+0000 and lone surrogates are refused in every text field, at any depth of definition.
    await expect(db.createRidePlan({ name: "a\u0000", definition: zone4, change: "create" })).rejects.toThrow("ride plan name holds a U+0000");
    await expect(db.createRidePlan({ name: "x", definition: zone4, change: "a\u0000" })).rejects.toThrow("ride plan change holds a U+0000");
    await expect(db.createRidePlan({ name: "a\uD800", definition: zone4, change: "create" })).rejects.toThrow("ride plan name holds a lone UTF-16 surrogate");
    await expect(db.createRidePlan({ name: "x", definition: zone4, change: "\uDC00b" })).rejects.toThrow("ride plan change holds a lone UTF-16 surrogate");
    await expect(
      db.createRidePlan({ name: "x", definition: { blocks: [{ notes: ["ok", "a\uD83D"] }] }, change: "create" }),
    ).rejects.toThrow("ride plan definition has a string value holding a lone UTF-16 surrogate");
    await expect(
      db.createRidePlan({ name: "x", definition: { blocks: [{ ["k\uDE00"]: 1 }] }, change: "create" }),
    ).rejects.toThrow("ride plan definition has a key holding a lone UTF-16 surrogate");
    await expect(
      db.createRidePlan({ name: "x", definition: { a: { b: [{ c: "x\u0000" }] } }, change: "create" }),
    ).rejects.toThrow(TypeError);
    await expect(
      db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "x", definition: zone4, change: "\u0000" }),
    ).rejects.toThrow("ride plan change holds a U+0000");
    // A surrogate pair (an emoji) is well formed and stored.
    await expect(db.createRidePlan({ name: "🚴", definition: { ["🚴"]: "🚴" }, change: "🚴" })).resolves.toMatchObject({ version: 1 });
    await expect(db.getRidePlan(v1.planId, 0)).rejects.toThrow(RangeError);
    // version is a Postgres integer.
    await expect(db.getRidePlan(v1.planId, 2147483648)).rejects.toThrow(RangeError);
    await expect(
      db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 2147483647, name: "x", definition: zone4, change: "edit" }),
    ).rejects.toThrow(RangeError);
    await expect(
      db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1.5, name: "x", definition: zone4, change: "edit" }),
    ).rejects.toThrow(RangeError);
  });

  test("stores the definition as JSON would round-trip it", async () => {
    const db = setup();
    const v1 = await db.createRidePlan({ name: "x", definition: { a: 1, gone: undefined, at: new Date(0) }, change: "create" });
    expect(v1.definition).toEqual({ a: 1, at: "1970-01-01T00:00:00.000Z" });
  });

  test("seeds versions through createMockDataLayer({ ridePlans })", async () => {
    const seed: RidePlanVersion[] = [
      { planId: "p1", version: 2, name: "Zone 4", definition: zone4, change: "edit", createdAt: "2026-12-02T00:00:00.000Z", planCreatedAt: "2026-12-01T00:00:00.000Z" },
      { planId: "p1", version: 1, name: "Zone 4", definition: zone4, change: "create", createdAt: "2026-12-01T00:00:00.000Z", planCreatedAt: "2026-12-01T00:00:00.000Z" },
      { planId: "p2", version: 1, name: "Recovery", definition: zone4, change: "create", createdAt: "2026-12-03T00:00:00.000Z", planCreatedAt: "2026-12-03T00:00:00.000Z" },
    ];
    const db = setup(seed);
    expect((await db.listRidePlans()).map((v) => [v.planId, v.version])).toEqual([
      ["p2", 1],
      ["p1", 2],
    ]);
    const v3 = await db.addRidePlanVersion({ planId: "p1", expectedVersion: 2, name: "Zone 4", definition: zone4, change: "edit" });
    expect(v3).toMatchObject({ version: 3, planCreatedAt: "2026-12-01T00:00:00.000Z" });
    // The seed array is copied, not adopted.
    seed[0].name = "changed";
    expect((await db.getRidePlan("p1", 2))!.name).toBe("Zone 4");
    expect(() => setup([seed[1], seed[1]])).toThrow("twice");
  });
});
