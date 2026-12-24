import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import manifest from "../../starkeep.manifest.json";
import { RidePlanConflictError, type DataLayer } from "./DataLayer";
import { createStarkeepDataLayer } from "./starkeep";
import { createFakeTransport, type FakeRequest, type FakeTable, type FakeTransport } from "./starkeep/fakeTransport";
import { RideRowJsonError } from "./starkeep/rideRows";
import { createRowClient } from "./starkeep/rows";
import {
  fromRidePlanVersionRow,
  RIDE_PLAN_TABLES,
  ridePlanVersionId,
  toRidePlanVersionRow,
  type RidePlanVersionRow,
} from "./starkeep/ridePlanRows";

// Ride plan storage on Starkeep (AI-894) over the strict fake row API, whose
// schema is the real manifest (an undeclared column fails the test). Mirrors
// mock.ridePlans.test.ts and supabase.ridePlans.test.ts, plus what is
// Starkeep's own: the `<plan_id>:<version>` ids, `ifAbsent` writes, JSON in
// text, archived_at, and that no version row is ever patched or deleted.

const TABLES = manifest.infraRequirements.appSpecificSyncable.tables as FakeTable[];
const def = { blocks: [{ kind: "steady", minutes: 10, zone: 2 }] };

let clock = Date.parse("2026-12-24T10:00:00.000Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock = Date.parse("2026-12-24T10:00:00.000Z");
  vi.setSystemTime(clock);
});
afterEach(() => {
  vi.useRealTimers();
});

/** A DataLayer over a fresh fake whose clock moves one second before every call. */
function setup(fake: FakeTransport = createFakeTransport(TABLES)): { db: DataLayer; fake: FakeTransport } {
  const inner = createStarkeepDataLayer(fake.transport);
  const db = Object.fromEntries(
    Object.entries(inner).map(([name, fn]) => [
      name,
      (...args: unknown[]) => {
        vi.setSystemTime((clock += 1000));
        return (fn as (...a: unknown[]) => unknown)(...args);
      },
    ]),
  ) as unknown as DataLayer;
  return { db, fake };
}

const calls = (fake: FakeTransport, from = 0) => fake.requests.slice(from).map((r: FakeRequest) => `${r.method} ${r.table}`);

/** No version row is ever PATCHed or DELETEd, and no request carries a column Starkeep reserves or drops. */
function expectAppendOnly(fake: FakeTransport) {
  for (const r of fake.requests) {
    if (r.table === RIDE_PLAN_TABLES.versions) expect(["GET", "POST"], `${r.method} ${r.table}`).toContain(r.method);
    if (r.table === RIDE_PLAN_TABLES.plans) expect(r.method, `${r.method} ${r.table}`).not.toBe("DELETE");
    const text = JSON.stringify(r.body ?? {}) + JSON.stringify(r.params);
    expect(text).not.toContain("user_id");
    expect(text).not.toContain("updated_at");
    expect(text).not.toContain("deleted_at");
  }
}

describe("ride plan rows", () => {
  test("a version row carries the <plan_id>:<version> id and the definition as JSON text, and maps back", () => {
    const row = toRidePlanVersionRow("p-1", 3, { name: "Zone 4", definition: def, change: "edit" }, "2026-12-24T10:00:00.000Z");
    expect(row).toEqual({
      id: "p-1:3",
      plan_id: "p-1",
      version: 3,
      name: "Zone 4",
      definition: JSON.stringify(def),
      change: "edit",
      created_at: "2026-12-24T10:00:00.000Z",
    });
    expect(ridePlanVersionId("p-1", 3)).toBe(row.id);
    expect(fromRidePlanVersionRow(row, { created_at: "2026-12-01T00:00:00.000Z" })).toEqual({
      planId: "p-1",
      version: 3,
      name: "Zone 4",
      definition: def,
      change: "edit",
      createdAt: "2026-12-24T10:00:00.000Z",
      planCreatedAt: "2026-12-01T00:00:00.000Z",
    });
  });

  test("a definition cell that does not parse throws RideRowJsonError naming the table, row and column", () => {
    const bad = { ...toRidePlanVersionRow("p-1", 1, { name: "x", definition: def, change: "create" }, "2026-12-24T10:00:00.000Z"), definition: "{nope" } as RidePlanVersionRow;
    expect(() => fromRidePlanVersionRow(bad, { created_at: "2026-12-24T10:00:00.000Z" })).toThrow(RideRowJsonError);
    expect(() => fromRidePlanVersionRow(bad, { created_at: "2026-12-24T10:00:00.000Z" })).toThrow(/ride_plan_versions row "p-1:1": column definition/);
  });
});

describe("Starkeep ride plans", () => {
  test("createRidePlan writes the plan, then version 1, both ifAbsent, and reads them back", async () => {
    const { db, fake } = setup();
    const v1 = await db.createRidePlan({ name: "Zone 4", definition: def, change: "create" });
    expect(v1).toEqual({
      planId: v1.planId,
      version: 1,
      name: "Zone 4",
      definition: def,
      change: "create",
      createdAt: "2026-12-24T10:00:01.000Z",
      planCreatedAt: "2026-12-24T10:00:01.000Z",
    });
    expect(calls(fake)).toEqual(["POST ride_plans", "POST ride_plan_versions"]);
    expect(fake.requests.every((r) => (r.body as { ifAbsent?: boolean }).ifAbsent === true)).toBe(true);
    expect(fake.tables.ride_plans).toEqual([{ id: v1.planId, created_at: v1.planCreatedAt, archived_at: null }]);
    expect(fake.tables.ride_plan_versions).toEqual([
      { id: `${v1.planId}:1`, plan_id: v1.planId, version: 1, name: "Zone 4", definition: JSON.stringify(def), change: "create", created_at: v1.createdAt },
    ]);
    expect(await db.getRidePlan(v1.planId)).toEqual(v1);
    expect(await db.getRidePlan(v1.planId, 1)).toEqual(v1);
    expect(await db.listRidePlans()).toEqual([v1]);
    expect(await db.listRidePlanVersions(v1.planId)).toEqual([v1]);
    expectAppendOnly(fake);
  });

  test("versions increase by one; heads are computed in memory, newest plan first", async () => {
    const { db, fake } = setup();
    const a = await db.createRidePlan({ name: "A", definition: def, change: "create" });
    const b = await db.createRidePlan({ name: "B", definition: def, change: "create" });
    const a2 = await db.addRidePlanVersion({ planId: a.planId, expectedVersion: 1, name: "A2", definition: { blocks: [] }, change: "rename" });
    const a3 = await db.addRidePlanVersion({ planId: a.planId, expectedVersion: 2, name: "A", definition: def, change: "restore v1" });
    expect([a2.version, a3.version]).toEqual([2, 3]);
    expect(a3.planCreatedAt).toBe(a.planCreatedAt);
    expect(await db.listRidePlans()).toEqual([b, a3]);
    expect((await db.listRidePlanVersions(a.planId)).map((v) => [v.version, v.name, v.change])).toEqual([
      [3, "A", "restore v1"],
      [2, "A2", "rename"],
      [1, "A", "create"],
    ]);
    expect(await db.getRidePlan(a.planId, 2)).toEqual(a2);
    expect(await db.getRidePlan(a.planId, 4)).toBeNull();
    // listRidePlans: live plans, their version numbers, then the head rows by id.
    const from = fake.requests.length;
    await db.listRidePlans();
    expect(calls(fake, from)).toEqual(["GET ride_plans", "GET ride_plan_versions", "GET ride_plan_versions"]);
    const headIds = (JSON.parse(fake.requests[from + 2].params.where) as { id: { in: string[] } }).id.in;
    expect(headIds.slice().sort()).toEqual([`${a.planId}:3`, `${b.planId}:1`].sort());
    expectAppendOnly(fake);
  });

  test("a stale or skipped expectedVersion throws RidePlanConflictError and writes nothing", async () => {
    const { db, fake } = setup();
    const v1 = await db.createRidePlan({ name: "Zone 4", definition: def, change: "create" });
    await db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "Zone 4", definition: def, change: "edit" });
    const before = JSON.stringify(fake.tables.ride_plan_versions);
    const err = await db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "Lost", definition: def, change: "edit" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RidePlanConflictError);
    expect(err).toMatchObject({ planId: v1.planId, currentVersion: 2, expectedVersion: 1 });
    expect((err as Error).message).toContain(`Ride plan ${v1.planId} is at version 2`);
    await expect(
      db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 7, name: "Gap", definition: def, change: "edit" }),
    ).rejects.toMatchObject({ currentVersion: 2 });
    expect(JSON.stringify(fake.tables.ride_plan_versions)).toBe(before);
    expectAppendOnly(fake);
  });

  test("a version another writer stored between the read and the insert is a conflict, and is not overwritten", async () => {
    const fake = createFakeTransport(TABLES);
    const { db } = setup(fake);
    const v1 = await db.createRidePlan({ name: "Zone 4", definition: def, change: "create" });
    // The other writer's version 2 lands right after this writer reads the head.
    const theirs = toRidePlanVersionRow(v1.planId, 2, { name: "Theirs", definition: def, change: "edit" }, "2026-12-24T10:00:01.500Z");
    const transport = fake.transport;
    let injected = false;
    const racing = setup({
      ...fake,
      transport: async (path, init) => {
        if (!injected && init.method === "POST" && path.includes("ride_plan_versions")) {
          injected = true;
          fake.tables.ride_plan_versions.push({ ...theirs });
        }
        return transport(path, init);
      },
    });
    await expect(
      racing.db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "Mine", definition: def, change: "edit" }),
    ).rejects.toMatchObject({ name: "RidePlanConflictError", currentVersion: 2 });
    expect(fake.tables.ride_plan_versions.find((r) => r.id === `${v1.planId}:2`)).toEqual(theirs);
  });

  test("a version id the sync runtime deleted (a tombstone) is stepped past, not reported as a conflict", async () => {
    const { db, fake } = setup();
    const v1 = await db.createRidePlan({ name: "Zone 4", definition: def, change: "create" });
    const rows = createRowClient(fake.transport);
    for (const n of [2, 3]) {
      await rows.insert("ride_plan_versions", toRidePlanVersionRow(v1.planId, n, { name: "x", definition: def, change: "edit" }, "2026-12-24T10:00:01.500Z"));
      await rows.remove("ride_plan_versions", { id: `${v1.planId}:${n}` });
    }
    // The tombstoned versions are invisible, so the head is still version 1.
    expect(await db.getRidePlan(v1.planId)).toEqual(v1);
    const v4 = await db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "Mine", definition: def, change: "edit" });
    expect(v4).toMatchObject({ planId: v1.planId, version: 4, name: "Mine" });
    expect(await db.getRidePlan(v1.planId)).toEqual(v4);
    expect((await db.listRidePlanVersions(v1.planId)).map((v) => v.version)).toEqual([4, 1]);
    // The plan stays editable from the version actually written.
    await expect(
      db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 4, name: "Next", definition: def, change: "edit" }),
    ).resolves.toMatchObject({ version: 5 });
    // expectedVersion is still the head the caller saw.
    await expect(
      db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "Stale", definition: def, change: "edit" }),
    ).rejects.toMatchObject({ name: "RidePlanConflictError", currentVersion: 5 });
  });

  test("after a tombstone, a live row at the next number is a conflict", async () => {
    const fake = createFakeTransport(TABLES);
    const { db } = setup(fake);
    const v1 = await db.createRidePlan({ name: "Zone 4", definition: def, change: "create" });
    const rows = createRowClient(fake.transport);
    await rows.insert("ride_plan_versions", toRidePlanVersionRow(v1.planId, 2, { name: "x", definition: def, change: "edit" }, "2026-12-24T10:00:01.500Z"));
    await rows.remove("ride_plan_versions", { id: `${v1.planId}:2` });
    // Another writer's version 3 lands right after this writer reads the head.
    const theirs = toRidePlanVersionRow(v1.planId, 3, { name: "Theirs", definition: def, change: "edit" }, "2026-12-24T10:00:01.600Z");
    const transport = fake.transport;
    let injected = false;
    const racing = setup({
      ...fake,
      transport: async (path, init) => {
        if (!injected && init.method === "POST" && path.includes("ride_plan_versions")) {
          injected = true;
          fake.tables.ride_plan_versions.push({ ...theirs });
        }
        return transport(path, init);
      },
    });
    await expect(
      racing.db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "Mine", definition: def, change: "edit" }),
    ).rejects.toMatchObject({ name: "RidePlanConflictError", currentVersion: 3, expectedVersion: 1 });
    expect(fake.tables.ride_plan_versions.find((r) => r.id === `${v1.planId}:3`)).toEqual(theirs);
  });

  test("gives up after 50 tombstoned version ids in a row", async () => {
    const { db, fake } = setup();
    const v1 = await db.createRidePlan({ name: "Zone 4", definition: def, change: "create" });
    const rows = createRowClient(fake.transport);
    for (let n = 2; n <= 51; n++) {
      await rows.insert("ride_plan_versions", toRidePlanVersionRow(v1.planId, n, { name: "x", definition: def, change: "edit" }, "2026-12-24T10:00:01.500Z"));
      await rows.remove("ride_plan_versions", { id: `${v1.planId}:${n}` });
    }
    const err = await db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "x", definition: def, change: "edit" }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(RidePlanConflictError);
    expect((err as Error).message).toContain(`versions 2 to 51 were all deleted`);
  });

  test("a deleted plan is archived, hidden from every read, refuses versions, and keeps its versions", async () => {
    const { db, fake } = setup();
    const keep = await db.createRidePlan({ name: "Recovery", definition: def, change: "create" });
    const gone = await db.createRidePlan({ name: "Over-unders", definition: def, change: "create" });
    await db.deleteRidePlan(gone.planId);
    const archivedAt = fake.tables.ride_plans.find((r) => r.id === gone.planId)!.archived_at;
    expect(archivedAt).toBe("2026-12-24T10:00:03.000Z");
    await db.deleteRidePlan(gone.planId); // already archived: no second PATCH, the first stamp stays
    await db.deleteRidePlan("missing");
    expect(fake.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
    expect(fake.tables.ride_plans.find((r) => r.id === gone.planId)!.archived_at).toBe(archivedAt);
    expect(await db.listRidePlans()).toEqual([keep]);
    expect(await db.getRidePlan(gone.planId)).toBeNull();
    expect(await db.getRidePlan(gone.planId, 1)).toBeNull();
    expect(await db.listRidePlanVersions(gone.planId)).toEqual([]);
    await expect(
      db.addRidePlanVersion({ planId: gone.planId, expectedVersion: 1, name: "x", definition: def, change: "edit" }),
    ).rejects.toThrow(`Ride plan ${gone.planId} not found`);
    await expect(
      db.addRidePlanVersion({ planId: "missing", expectedVersion: 1, name: "x", definition: def, change: "edit" }),
    ).rejects.toThrow("Ride plan missing not found");
    expect(fake.tables.ride_plan_versions.filter((r) => r.plan_id === gone.planId)).toHaveLength(1);
    expectAppendOnly(fake);
  });

  test("a plan with no version (a create that failed part-way) is invisible and refuses versions", async () => {
    const { db, fake } = setup();
    fake.tables.ride_plans.push({ id: "empty", created_at: "2026-12-24T09:00:00.000Z", archived_at: null });
    expect(await db.listRidePlans()).toEqual([]);
    expect(await db.getRidePlan("empty")).toBeNull();
    expect(await db.listRidePlanVersions("empty")).toEqual([]);
    await expect(
      db.addRidePlanVersion({ planId: "empty", expectedVersion: 1, name: "x", definition: def, change: "edit" }),
    ).rejects.toThrow("Ride plan empty not found");
  });

  test("lists more than one page of plans and versions", async () => {
    const { db, fake } = setup();
    for (let i = 0; i < 520; i++) {
      const id = `p-${String(i).padStart(3, "0")}`;
      fake.tables.ride_plans.push({ id, created_at: new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 1000).toISOString(), archived_at: null });
      fake.tables.ride_plan_versions.push(toRidePlanVersionRow(id, 1, { name: id, definition: def, change: "create" }, "2026-12-01T00:00:00.000Z"));
    }
    const heads = await db.listRidePlans();
    expect(heads).toHaveLength(520);
    expect(heads[0].planId).toBe("p-519");
    expect(heads[519].planId).toBe("p-000");
  });

  test("refuses what the Supabase columns refuse, before any request", async () => {
    const { db, fake } = setup();
    await expect(db.createRidePlan({ name: "", definition: def, change: "create" })).rejects.toThrow(RangeError);
    await expect(db.createRidePlan({ name: "x", definition: null, change: "create" })).rejects.toThrow("definition is required");
    await expect(db.createRidePlan({ name: "a\u0000", definition: def, change: "create" })).rejects.toThrow("ride plan name holds a U+0000");
    await expect(
      db.addRidePlanVersion({ planId: "p", expectedVersion: 1, name: "x", definition: def, change: "\uD800" }),
    ).rejects.toThrow("ride plan change holds a lone UTF-16 surrogate");
    await expect(
      db.createRidePlan({ name: "x", definition: { blocks: [{ ["\uDC00"]: "ok" }] }, change: "create" }),
    ).rejects.toThrow("ride plan definition has a key holding a lone UTF-16 surrogate");
    await expect(db.getRidePlan("p", -1)).rejects.toThrow(RangeError);
    await expect(
      db.addRidePlanVersion({ planId: "p", expectedVersion: Number.NaN, name: "x", definition: def, change: "edit" }),
    ).rejects.toThrow(RangeError);
    expect(fake.requests).toHaveLength(0);
  });
});
