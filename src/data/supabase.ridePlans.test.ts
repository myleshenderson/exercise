import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { RidePlanConflictError } from "./DataLayer";
import { createSupabaseStub, type StubRow } from "./supabaseStub";
import {
  addRidePlanVersion,
  createRidePlan,
  createSupabaseDataLayer,
  deleteRidePlan,
  getRidePlan,
  listRidePlans,
  listRidePlanVersions,
} from "./supabase";

// Ride plan storage on Supabase (AI-894) through the recording stub: the
// requests each standalone function sends, and how it maps and reacts to the
// replies. supabase/migrations/20261224160135_ride_plans.sql is the schema.

const clientHolder = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("./supabaseClient", () => ({ getSupabase: () => clientHolder.client }));

const NOW = "2026-12-24T12:00:00.000Z";
const FAIL = { message: "simulated postgres failure", code: "XX000" };
const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const GONE = "33333333-3333-4333-8333-333333333333";
const def = { blocks: [{ kind: "steady", minutes: 10 }] };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse(NOW));
});
afterEach(() => {
  vi.useRealTimers();
  clientHolder.client = null;
});

const versionRow = (planId: string, version: number, over: StubRow = {}): StubRow => ({
  id: `v-${planId.slice(0, 1)}-${version}`,
  plan_id: planId,
  user_id: "user-1",
  version,
  name: `Plan ${planId.slice(0, 1)}`,
  definition: def,
  change: version === 1 ? "create" : "edit",
  created_at: `2026-12-0${version}T00:00:00+00:00`,
  ...over,
});

/** ride_plans, ride_plan_versions and the foreign key between them, for table-backed reads. */
function tableStub() {
  return createSupabaseStub({
    tables: {
      ride_plans: [
        { id: P1, user_id: "user-1", created_at: "2026-12-01T00:00:00+00:00", deleted_at: null },
        { id: GONE, user_id: "user-1", created_at: "2026-12-02T00:00:00+00:00", deleted_at: "2026-12-05T00:00:00+00:00" },
      ],
      ride_plan_versions: [versionRow(P1, 1), versionRow(P1, 2), versionRow(P1, 3), versionRow(GONE, 1)],
    },
    foreignKeys: [{ from: "ride_plan_versions", column: "plan_id", to: "ride_plans" }],
  });
}

describe("listRidePlans", () => {
  test("pages ride_plan_heads newest plan first (plan_id breaks ties) and maps each head", async () => {
    const stub = createSupabaseStub({
      tables: {
        ride_plan_heads: [
          { plan_id: P1, version: 3, name: "Zone 4", definition: def, change: "edit", created_at: "2026-12-03T00:00:00+00:00", plan_created_at: "2026-12-01T00:00:00+00:00" },
          { plan_id: P2, version: 1, name: "Recovery", definition: def, change: "create", created_at: "2026-12-04T00:00:00+00:00", plan_created_at: "2026-12-04T00:00:00+00:00" },
        ],
      },
    });
    expect(await listRidePlans(stub.client)).toEqual([
      { planId: P2, version: 1, name: "Recovery", definition: def, change: "create", createdAt: "2026-12-04T00:00:00+00:00", planCreatedAt: "2026-12-04T00:00:00+00:00" },
      { planId: P1, version: 3, name: "Zone 4", definition: def, change: "edit", createdAt: "2026-12-03T00:00:00+00:00", planCreatedAt: "2026-12-01T00:00:00+00:00" },
    ]);
    const q = stub.queries[0];
    expect(q.table).toBe("ride_plan_heads");
    expect(q.steps.filter((s) => s.method === "order").map((s) => s.args)).toEqual([
      ["plan_created_at", { ascending: false }],
      ["plan_id"],
    ]);
    expect(q.steps.find((s) => s.method === "range")!.args).toEqual([0, 999]);
  });

  test("a failed read throws", async () => {
    const stub = createSupabaseStub();
    stub.reply({ error: FAIL });
    await expect(listRidePlans(stub.client)).rejects.toBe(FAIL);
  });
});

describe("getRidePlan", () => {
  test("without a version reads the head from ride_plan_heads", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: { ...versionRow(P1, 3), plan_created_at: "2026-12-01T00:00:00+00:00" } });
    expect(await getRidePlan(stub.client, P1)).toMatchObject({ planId: P1, version: 3, planCreatedAt: "2026-12-01T00:00:00+00:00" });
    expect(stub.queries[0].table).toBe("ride_plan_heads");
    expect(stub.filters(stub.queries[0])).toEqual([["eq", "plan_id", P1]]);
    expect(await getRidePlan(stub.client, P2)).toBeNull(); // no row: missing, deleted or empty
  });

  test("with a version reads that version of a live plan, planCreatedAt from the embedded plan", async () => {
    const stub = tableStub();
    expect(await getRidePlan(stub.client, P1, 2)).toEqual({
      planId: P1,
      version: 2,
      name: "Plan 1",
      definition: def,
      change: "edit",
      createdAt: "2026-12-02T00:00:00+00:00",
      planCreatedAt: "2026-12-01T00:00:00+00:00",
    });
    expect(stub.filters(stub.queries[0])).toEqual([
      ["eq", "plan_id", P1],
      ["eq", "version", 2],
      ["is", "ride_plans.deleted_at", null],
    ]);
    expect(await getRidePlan(stub.client, P1, 9)).toBeNull();
    expect(await getRidePlan(stub.client, GONE, 1)).toBeNull();
  });

  test("an id that is not a uuid names no plan and sends nothing; a bad version number throws", async () => {
    const stub = createSupabaseStub();
    expect(await getRidePlan(stub.client, "plan-1")).toBeNull();
    expect(await getRidePlan(stub.client, "plan-1", 1)).toBeNull();
    expect(await listRidePlanVersions(stub.client, "plan-1")).toEqual([]);
    await deleteRidePlan(stub.client, "plan-1");
    expect(stub.queries).toHaveLength(0);
    await expect(getRidePlan(stub.client, P1, 0)).rejects.toThrow(RangeError);
  });
});

describe("listRidePlanVersions", () => {
  test("every version of a live plan, newest first; [] for a deleted or missing plan", async () => {
    const stub = tableStub();
    expect((await listRidePlanVersions(stub.client, P1)).map((v) => [v.version, v.planCreatedAt])).toEqual([
      [3, "2026-12-01T00:00:00+00:00"],
      [2, "2026-12-01T00:00:00+00:00"],
      [1, "2026-12-01T00:00:00+00:00"],
    ]);
    expect(await listRidePlanVersions(stub.client, GONE)).toEqual([]);
    expect(await listRidePlanVersions(stub.client, P2)).toEqual([]);
  });
});

describe("createRidePlan", () => {
  test("inserts the plan, then version 1; user_id is left to the column defaults", async () => {
    const stub = createSupabaseStub();
    stub.reply(
      { data: { id: P1, created_at: "2026-12-24T12:00:00+00:00" } },
      { data: versionRow(P1, 1, { name: "Zone 4", created_at: "2026-12-24T12:00:00+00:00" }) },
    );
    const v1 = await createRidePlan(stub.client, { name: "Zone 4", definition: def, change: "create" });
    expect(v1).toEqual({
      planId: P1,
      version: 1,
      name: "Zone 4",
      definition: def,
      change: "create",
      createdAt: "2026-12-24T12:00:00+00:00",
      planCreatedAt: "2026-12-24T12:00:00+00:00",
    });
    expect(stub.queries.map((q) => [q.table, q.op, q.payload])).toEqual([
      ["ride_plans", "insert", {}],
      ["ride_plan_versions", "insert", { plan_id: P1, version: 1, name: "Zone 4", definition: def, change: "create" }],
    ]);
  });

  test("a failed plan insert writes no version; a failed version insert throws (the empty plan stays hidden)", async () => {
    const stub = createSupabaseStub();
    stub.reply({ error: FAIL });
    await expect(createRidePlan(stub.client, { name: "Zone 4", definition: def, change: "create" })).rejects.toBe(FAIL);
    expect(stub.queries).toHaveLength(1);
    stub.reply({ data: { id: P1, created_at: NOW } }, { error: FAIL });
    await expect(createRidePlan(stub.client, { name: "Zone 4", definition: def, change: "create" })).rejects.toBe(FAIL);
    expect(stub.queries).toHaveLength(3);
  });

  test("refuses what the columns refuse before any query", async () => {
    const stub = createSupabaseStub();
    await expect(createRidePlan(stub.client, { name: "x".repeat(81), definition: def, change: "create" })).rejects.toThrow(RangeError);
    await expect(createRidePlan(stub.client, { name: "x", definition: undefined, change: "create" })).rejects.toThrow("definition");
    await expect(createRidePlan(stub.client, { name: "x", definition: def, change: "a\u0000" })).rejects.toThrow("ride plan change holds a U+0000");
    await expect(createRidePlan(stub.client, { name: "\uDBFF", definition: def, change: "create" })).rejects.toThrow("ride plan name holds a lone UTF-16 surrogate");
    await expect(
      createRidePlan(stub.client, { name: "x", definition: { blocks: [{ note: "\uDFFFz" }] }, change: "create" }),
    ).rejects.toThrow("ride plan definition has a string value holding a lone UTF-16 surrogate");
    await expect(
      addRidePlanVersion(stub.client, { planId: P1, expectedVersion: 1, name: "x", definition: { ["\u0000"]: 1 }, change: "edit" }),
    ).rejects.toThrow("ride plan definition has a key holding a U+0000");
    expect(stub.queries).toHaveLength(0);
  });
});

describe("addRidePlanVersion", () => {
  const head = (version: number) => ({ data: { ...versionRow(P1, version), plan_created_at: "2026-12-01T00:00:00+00:00" } });
  const input = { planId: P1, expectedVersion: 2, name: "Zone 4", definition: def, change: "edit" };

  test("reads the head, then inserts expectedVersion + 1", async () => {
    const stub = createSupabaseStub();
    stub.reply(head(2), { data: versionRow(P1, 3, { name: "Zone 4", created_at: NOW }) });
    expect(await addRidePlanVersion(stub.client, input)).toMatchObject({ planId: P1, version: 3, planCreatedAt: "2026-12-01T00:00:00+00:00" });
    expect(stub.queries.map((q) => [q.table, q.op])).toEqual([
      ["ride_plan_heads", "select"],
      ["ride_plan_versions", "insert"],
    ]);
    expect(stub.queries[1].payload).toEqual({ plan_id: P1, version: 3, name: "Zone 4", definition: def, change: "edit" });
  });

  test("a head past expectedVersion (or behind it) is a conflict, with no insert", async () => {
    const stub = createSupabaseStub();
    stub.reply(head(4));
    const err = await addRidePlanVersion(stub.client, input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RidePlanConflictError);
    expect(err).toMatchObject({ planId: P1, currentVersion: 4, expectedVersion: 2 });
    expect((err as Error).message).toContain(`Ride plan ${P1} is at version 4`);
    stub.reply(head(1));
    await expect(addRidePlanVersion(stub.client, input)).rejects.toMatchObject({ currentVersion: 1 });
    expect(stub.queries.every((q) => q.op === "select")).toBe(true);
  });

  test("a unique violation (23505) from a concurrent save is a conflict naming the version now current", async () => {
    const stub = createSupabaseStub();
    stub.reply(head(2), { error: { code: "23505", message: "duplicate key value violates unique constraint" } }, head(3));
    await expect(addRidePlanVersion(stub.client, input)).rejects.toMatchObject({ name: "RidePlanConflictError", currentVersion: 3 });
    // When that re-read fails too, the version that exists is at least expectedVersion + 1.
    stub.reply(head(2), { error: { code: "23505", message: "duplicate" } }, { error: FAIL });
    await expect(addRidePlanVersion(stub.client, input)).rejects.toMatchObject({ currentVersion: 3 });
  });

  test("a missing, deleted or empty plan is not found; other insert errors throw as they are", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: null });
    await expect(addRidePlanVersion(stub.client, input)).rejects.toThrow(`Ride plan ${P1} not found`);
    await expect(addRidePlanVersion(stub.client, { ...input, planId: "not-a-uuid" })).rejects.toThrow("Ride plan not-a-uuid not found");
    stub.reply(head(2), { error: FAIL });
    await expect(addRidePlanVersion(stub.client, input)).rejects.toBe(FAIL);
    await expect(addRidePlanVersion(stub.client, { ...input, expectedVersion: 0 })).rejects.toThrow(RangeError);
  });
});

describe("deleteRidePlan", () => {
  test("stamps deleted_at on the plan only while it is live; never touches a version", async () => {
    const stub = createSupabaseStub();
    await deleteRidePlan(stub.client, P1);
    expect(stub.queries).toHaveLength(2);
    // AI-898: first, is a live day still running the plan?
    expect(stub.queries[0]).toMatchObject({ table: "workout_days", op: "select" });
    expect(stub.filters(stub.queries[0])).toEqual([
      ["eq", "ride_plan_id", P1],
      ["is", "deleted_at", null],
    ]);
    expect(stub.queries[1]).toMatchObject({ table: "ride_plans", op: "update", payload: { deleted_at: NOW } });
    expect(stub.filters(stub.queries[1])).toEqual([
      ["eq", "id", P1],
      ["is", "deleted_at", null],
    ]);
    stub.reply({ data: null }, { error: FAIL });
    await expect(deleteRidePlan(stub.client, P1)).rejects.toBe(FAIL);
    stub.reply({ error: FAIL });
    await expect(deleteRidePlan(stub.client, P1)).rejects.toBe(FAIL);
  });

  test("refuses while a live day runs the plan (AI-898), and writes nothing", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: { name: "Ride" } });
    await expect(deleteRidePlan(stub.client, P1)).rejects.toThrow(
      `Ride plan ${P1} is used by day "Ride"; clear it with set_day_ride_plan first`,
    );
    expect(stub.queries.filter((q) => q.op === "update")).toEqual([]);
  });
});

describe("Supabase DataLayer ride plan methods", () => {
  test("forward to the standalone functions over the shared client", async () => {
    const stub = createSupabaseStub();
    clientHolder.client = stub.client;
    const db = createSupabaseDataLayer();
    await db.listRidePlans();
    await db.getRidePlan(P1);
    await db.getRidePlan(P1, 2);
    await db.listRidePlanVersions(P1);
    await db.deleteRidePlan(P1);
    expect(stub.queries.map((q) => `${q.op} ${q.table}`)).toEqual([
      "select ride_plan_heads",
      "select ride_plan_heads",
      "select ride_plan_versions",
      "select ride_plan_versions",
      "select workout_days",
      "update ride_plans",
    ]);
    stub.reply({ data: { id: P1, created_at: NOW } }, { data: versionRow(P1, 1) });
    await expect(db.createRidePlan({ name: "x", definition: def, change: "create" })).resolves.toMatchObject({ version: 1 });
    stub.reply({ data: null });
    await expect(db.addRidePlanVersion({ planId: P1, expectedVersion: 1, name: "x", definition: def, change: "edit" })).rejects.toThrow("not found");
  });

  test("supabase-js sends the version reads as an inner embed filtered on the plan's deleted_at", async () => {
    const urls: URL[] = [];
    const fetch = async (input: RequestInfo | URL) => {
      urls.push(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url));
      return new Response("[]", { status: 200, headers: { "content-type": "application/json", "content-range": "*/0" } });
    };
    clientHolder.client = createClient("https://stub.supabase.co", "anon-key", {
      global: { fetch },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const db = createSupabaseDataLayer();
    await db.listRidePlanVersions(P1);
    await db.listRidePlans();
    expect(urls[0].pathname).toBe("/rest/v1/ride_plan_versions");
    expect(Object.fromEntries(urls[0].searchParams)).toEqual({
      select: "plan_id,version,name,definition,change,created_at,ride_plans!inner(created_at,deleted_at)",
      plan_id: `eq.${P1}`,
      "ride_plans.deleted_at": "is.null",
      order: "version.desc",
      offset: "0",
      limit: "1000",
    });
    expect(urls[1].pathname).toBe("/rest/v1/ride_plan_heads");
    expect(Object.fromEntries(urls[1].searchParams)).toEqual({
      select: "plan_id,version,name,definition,change,created_at,plan_created_at",
      order: "plan_created_at.desc,plan_id.asc",
      offset: "0",
      limit: "1000",
    });
  });
});
