import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { dayNotFound, ridePlanNotFound } from "./DataLayer";
import { createSupabaseStub, type StubRow } from "./supabaseStub";
import { completeRideSession, createSupabaseDataLayer, setDayRidePlan } from "./supabase";

// Ride days on Supabase (AI-898) through the recording stub: the requests
// setDayRidePlan and completeRideSession send, how they react to the replies
// (RLS shows up there as a plan the caller cannot see, or a refused write),
// the completion rule in getWorkoutDays, and the RLS policies themselves in
// supabase/migrations/20261224165031_ride_days.sql.

const clientHolder = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("./supabaseClient", () => ({ getSupabase: () => clientHolder.client }));

const NOW = "2026-12-24T12:00:00.000Z";
const FAIL = { message: "simulated postgres failure", code: "XX000" };
const RLS = { message: 'new row violates row-level security policy for table "sessions"', code: "42501" };
const PLAN = "11111111-1111-4111-8111-111111111111";
const DAY = "22222222-2222-4222-8222-222222222222";
const SESSION = "33333333-3333-4333-8333-333333333333";
const def = { blocks: [] };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse(NOW));
});
afterEach(() => {
  vi.useRealTimers();
  clientHolder.client = null;
});

const head = { plan_id: PLAN, version: 2, name: "Zone 4", definition: def, change: "edit", created_at: NOW, plan_created_at: NOW };
const version = (v: number) => ({ ...head, version: v, ride_plans: { created_at: NOW, deleted_at: null } });
const sessionRow = (over: StubRow = {}): StubRow => ({
  id: SESSION,
  workout_day_id: DAY,
  performed_on: "2026-12-24",
  created_at: NOW,
  ride_plan_id: PLAN,
  ride_plan_version: 2,
  completed_at: NOW,
  session_sets: [],
  ...over,
});

describe("setDayRidePlan", () => {
  test("reads the plan's head (RLS scoped), then updates the live day", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: head }, { data: [{ id: DAY }] });
    await setDayRidePlan(stub.client, DAY, PLAN);
    expect(stub.queries.map((q) => [q.table, q.op])).toEqual([
      ["ride_plan_heads", "select"],
      ["workout_days", "update"],
    ]);
    expect(stub.filters(stub.queries[0])).toEqual([["eq", "plan_id", PLAN]]);
    expect(stub.queries[1].payload).toEqual({ ride_plan_id: PLAN });
    expect(stub.filters(stub.queries[1])).toEqual([
      ["eq", "id", DAY],
      ["is", "deleted_at", null],
    ]);
  });

  test("null clears the plan without reading one", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: [{ id: DAY }] });
    await setDayRidePlan(stub.client, DAY, null);
    expect(stub.queries.map((q) => [q.table, q.op, q.payload])).toEqual([["workout_days", "update", { ride_plan_id: null }]]);
  });

  test("a plan the caller cannot see (missing, deleted, or another user's under RLS) is ridePlanNotFound, and nothing is written", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: null });
    await expect(setDayRidePlan(stub.client, DAY, PLAN)).rejects.toThrow(ridePlanNotFound(PLAN).message);
    await expect(setDayRidePlan(stub.client, DAY, "not-a-uuid")).rejects.toThrow(ridePlanNotFound("not-a-uuid").message);
    expect(stub.queries.map((q) => q.op)).toEqual(["select"]);
  });

  test("an update matching no live day (missing, deleted, or another user's) is dayNotFound", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: head }, { data: [] });
    await expect(setDayRidePlan(stub.client, DAY, PLAN)).rejects.toThrow(dayNotFound(DAY).message);
    await expect(setDayRidePlan(stub.client, "not-a-uuid", null)).rejects.toThrow(dayNotFound("not-a-uuid").message);
    expect(stub.queries).toHaveLength(2);
  });

  test("a write RLS refuses (the plan became another user's between the read and the write) throws that error", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: head }, { error: RLS });
    await expect(setDayRidePlan(stub.client, DAY, PLAN)).rejects.toBe(RLS);
  });
});

describe("completeRideSession", () => {
  const input = { workoutDayId: DAY, ridePlanId: PLAN, ridePlanVersion: 2, date: "2026-12-24" };

  test("with no session for the day and date, inserts one carrying the ride and completed_at", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: version(2) }, { data: { id: DAY } }, { data: null }, { data: sessionRow() });
    expect(await completeRideSession(stub.client, input)).toEqual({
      id: SESSION,
      workoutDayId: DAY,
      performedOn: "2026-12-24",
      exercises: [],
      ridePlanId: PLAN,
      ridePlanVersion: 2,
      completedAt: NOW,
    });
    expect(stub.queries.map((q) => [q.table, q.op])).toEqual([
      ["ride_plan_versions", "select"],
      ["workout_days", "select"],
      ["sessions", "select"],
      ["sessions", "insert"],
    ]);
    expect(stub.filters(stub.queries[0])).toEqual([
      ["eq", "plan_id", PLAN],
      ["eq", "version", 2],
      ["is", "ride_plans.deleted_at", null],
    ]);
    expect(stub.filters(stub.queries[2])).toEqual([
      ["eq", "performed_on", "2026-12-24"],
      ["eq", "workout_day_id", DAY],
    ]);
    expect(stub.queries[2].steps.slice(-3).map((s) => [s.method, ...s.args])).toEqual([
      ["order", "created_at", { ascending: false }],
      ["limit", 1],
      ["maybeSingle"],
    ]);
    expect(stub.queries[3].payload).toEqual({
      workout_day_id: DAY,
      performed_on: "2026-12-24",
      ride_plan_id: PLAN,
      ride_plan_version: 2,
      completed_at: NOW,
    });
  });

  test("reuses the day's session on that date, keeps its sets, and keeps a completed_at already set (idempotent)", async () => {
    const stub = createSupabaseStub();
    const earlier = "2026-12-24T11:00:00.000Z";
    const sets = [{ exercise_id: "ex-1", set_number: 1, weight: "100", reps: 5 }];
    stub.reply(
      { data: version(2) },
      { data: { id: DAY } },
      { data: { id: SESSION, ride_plan_id: PLAN, ride_plan_version: 2, completed_at: earlier } },
      { data: sessionRow({ completed_at: earlier, session_sets: sets }) },
    );
    const s = await completeRideSession(stub.client, input);
    expect(s).toMatchObject({ id: SESSION, completedAt: earlier, exercises: [{ exerciseId: "ex-1", sets: [{ setNumber: 1, weight: 100, reps: 5 }] }] });
    expect(stub.queries[3]).toMatchObject({
      table: "sessions",
      op: "update",
      payload: { ride_plan_id: PLAN, ride_plan_version: 2, completed_at: earlier },
    });
    expect(stub.filters(stub.queries[3])).toEqual([["eq", "id", SESSION]]);
  });

  test.each([
    ["no completed_at", { ride_plan_id: null, ride_plan_version: null, completed_at: null }],
    ["another version's completed_at", { ride_plan_id: PLAN, ride_plan_version: 1, completed_at: "2026-12-24T08:00:00.000Z" }],
  ])("a reused session with %s gets now()", async (_label, existing) => {
    const stub = createSupabaseStub();
    stub.reply({ data: version(2) }, { data: { id: DAY } }, { data: { id: SESSION, ...existing } }, { data: sessionRow() });
    await completeRideSession(stub.client, input);
    expect(stub.filters(stub.queries[2])).toEqual([
      ["eq", "performed_on", "2026-12-24"],
      ["eq", "workout_day_id", DAY],
    ]);
    expect(stub.queries[3].payload).toEqual({ ride_plan_id: PLAN, ride_plan_version: 2, completed_at: NOW });
  });

  test("with no day, looks for a day-less session of the same plan on that date, and reads no day", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: version(1) }, { data: null }, { data: sessionRow({ workout_day_id: null, ride_plan_version: 1 }) });
    const s = await completeRideSession(stub.client, { ...input, workoutDayId: null, ridePlanVersion: 1 });
    expect(s).toMatchObject({ workoutDayId: null, ridePlanVersion: 1 });
    expect(stub.queries.map((q) => [q.table, q.op])).toEqual([
      ["ride_plan_versions", "select"],
      ["sessions", "select"],
      ["sessions", "insert"],
    ]);
    expect(stub.filters(stub.queries[1])).toEqual([
      ["eq", "performed_on", "2026-12-24"],
      ["is", "workout_day_id", null],
      ["eq", "ride_plan_id", PLAN],
    ]);
  });

  test("a version the caller cannot read (missing, plan deleted, or another user's under RLS) is ridePlanNotFound, and nothing is written", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: null });
    await expect(completeRideSession(stub.client, input)).rejects.toThrow(ridePlanNotFound(PLAN).message);
    expect(stub.queries).toHaveLength(1);
  });

  test("a day the caller cannot read is dayNotFound, and nothing is written", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: version(2) }, { data: null });
    await expect(completeRideSession(stub.client, input)).rejects.toThrow(dayNotFound(DAY).message);
    stub.reply({ data: version(2) });
    await expect(completeRideSession(stub.client, { ...input, workoutDayId: "nope" })).rejects.toThrow(dayNotFound("nope").message);
    expect(stub.queries.map((q) => q.op)).not.toContain("insert");
  });

  test("refuses a bad date or version before any request", async () => {
    const stub = createSupabaseStub();
    await expect(completeRideSession(stub.client, { ...input, date: "2026-12-24T00:00" })).rejects.toThrow(RangeError);
    await expect(completeRideSession(stub.client, { ...input, ridePlanVersion: 1.5 })).rejects.toThrow(RangeError);
    expect(stub.queries).toEqual([]);
  });

  test("a write RLS refuses throws that error; a failed read throws too", async () => {
    const stub = createSupabaseStub();
    stub.reply({ data: version(2) }, { data: { id: DAY } }, { data: null }, { error: RLS });
    await expect(completeRideSession(stub.client, input)).rejects.toBe(RLS);
    stub.reply({ data: version(2) }, { data: { id: DAY } }, { error: FAIL });
    await expect(completeRideSession(stub.client, input)).rejects.toBe(FAIL);
  });

  test.each([
    ["insert", { data: null }],
    ["update", { data: { id: "44444444-4444-4444-8444-444444444444", ride_plan_id: null, ride_plan_version: null, completed_at: null } }],
  ])("a unique violation on %s (a concurrent call recorded the day's ride first) returns that session", async (_op, found) => {
    const stub = createSupabaseStub();
    const UNIQUE = { message: 'duplicate key value violates unique constraint "sessions_one_ride_per_day_date"', code: "23505" };
    const earlier = "2026-12-24T11:59:59.000Z";
    stub.reply({ data: version(2) }, { data: { id: DAY } }, found, { error: UNIQUE }, { data: sessionRow({ completed_at: earlier }) });
    expect(await completeRideSession(stub.client, input)).toMatchObject({ id: SESSION, ridePlanId: PLAN, completedAt: earlier });
    expect(stub.queries.map((q) => [q.table, q.op])).toEqual([
      ["ride_plan_versions", "select"],
      ["workout_days", "select"],
      ["sessions", "select"],
      ["sessions", _op],
      ["sessions", "select"],
    ]);
    expect(stub.filters(stub.queries[4])).toEqual([
      ["eq", "workout_day_id", DAY],
      ["eq", "performed_on", "2026-12-24"],
      ["not", "ride_plan_id", "is", null],
    ]);
  });

  test("a unique violation with no ride to read back, or a failed read-back, throws", async () => {
    const stub = createSupabaseStub();
    const UNIQUE = { message: "duplicate key", code: "23505" };
    stub.reply({ data: version(2) }, { data: { id: DAY } }, { data: null }, { error: UNIQUE }, { data: null });
    await expect(completeRideSession(stub.client, input)).rejects.toBe(UNIQUE);
    stub.reply({ data: version(2) }, { data: { id: DAY } }, { data: null }, { error: UNIQUE }, { error: FAIL });
    await expect(completeRideSession(stub.client, input)).rejects.toBe(FAIL);
  });

  test("is the DataLayer's completeRideSession", async () => {
    const stub = createSupabaseStub();
    clientHolder.client = stub.client;
    stub.reply({ data: version(2) }, { data: { id: DAY } }, { data: null }, { data: sessionRow() });
    expect(await createSupabaseDataLayer().completeRideSession(input)).toMatchObject({ id: SESSION, ridePlanId: PLAN });
  });
});

describe("getWorkoutDays completion rule (sessions table-backed)", () => {
  /** Four days of one program; each day's sessions decide whether it is done. */
  function setup(sessions: StubRow[], sessionSets: StubRow[]) {
    const stub = createSupabaseStub({
      tables: {
        workout_days: ["A", "B", "C", "D"].map((name, i) => ({
          id: `day-${name}`, name, position: i, program_id: "prog-1", program_position: i, deleted_at: null, ride_plan_id: name === "B" ? PLAN : null,
        })),
        programs: [{ id: "prog-1", name: "Base", deleted_at: null }],
        sessions,
        session_sets: sessionSets,
        workout_day_exercises: [],
      },
      foreignKeys: [{ from: "session_sets", column: "session_id", to: "sessions" }],
    });
    clientHolder.client = stub.client;
    return createSupabaseDataLayer();
  }
  const available = async (db: ReturnType<typeof setup>) => (await db.getWorkoutDays()).filter((d) => d.isAvailable).map((d) => d.name);
  const s = (id: string, day: string, completed_at: string | null = null) => ({ id, workout_day_id: day, completed_at });

  test("neither sets nor completed_at: not done", async () => {
    expect(await available(setup([s("s-1", "day-A")], []))).toEqual(["A"]);
  });

  test("sets only: done", async () => {
    expect(await available(setup([s("s-1", "day-A")], [{ id: "ss-1", session_id: "s-1" }]))).toEqual(["B"]);
  });

  test("completed_at only: done", async () => {
    const db = setup([s("s-1", "day-A", NOW), s("s-2", "day-B", NOW)], []);
    expect(await available(db)).toEqual(["C"]);
    expect((await db.getWorkoutDays()).map((d) => d.ridePlanId)).toEqual([null, PLAN, null, null]);
  });
});

describe("RLS in 20261224165031_ride_days.sql", () => {
  const sql = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "supabase", "migrations", "20261224165031_ride_days.sql"),
    "utf8",
  );
  const OWNS_PLAN = "ride_plan_id is null\n      or exists (select 1 from ride_plans rp where rp.id = ride_plan_id and rp.user_id = auth.uid())";
  const OWNS_DAY = "workout_day_id is null\n      or exists (select 1 from workout_days wd where wd.id = workout_day_id and wd.user_id = auth.uid())";
  /** The text of `create policy "<name>" on <table>` up to its closing `;`. */
  const policy = (name: string, table: string) => {
    const start = sql.indexOf(`create policy "${name}" on ${table} `);
    expect(start, `${name} on ${table}`).toBeGreaterThan(-1);
    expect(sql.slice(0, start)).toContain(`drop policy "${name}" on ${table};`);
    return sql.slice(start, sql.indexOf(";", start));
  };

  test.each([
    ["own_insert", "workout_days"],
    ["own_update", "workout_days"],
    ["own_insert", "sessions"],
    ["own_update", "sessions"],
  ])("%s on %s requires a non-null ride_plan_id to be the caller's plan and keeps user_id = auth.uid()", (name, table) => {
    const text = policy(name, table);
    expect(text).toContain("with check (\n    user_id = auth.uid()");
    expect(text).toContain(OWNS_PLAN);
    if (name === "own_update") expect(text).toContain("using (user_id = auth.uid())");
    // 0003_harden_child_rls.sql's day check stays on sessions.
    if (table === "sessions") expect(text).toContain(OWNS_DAY);
  });

  test("pairs ride_plan_id with ride_plan_version and changes no existing row", () => {
    expect(sql).toContain("check ((ride_plan_id is null) = (ride_plan_version is null))");
    expect(sql).toContain(
      "create unique index sessions_one_ride_per_day_date on sessions (workout_day_id, performed_on)\n  where ride_plan_id is not null and workout_day_id is not null;",
    );
    expect(sql).not.toMatch(/^\s*(update|delete|insert|truncate)\b/im);
    expect(sql.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
});
