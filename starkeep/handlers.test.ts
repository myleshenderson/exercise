// @vitest-environment node
// api/mcp.ts reaches src/data/supabaseClient.ts, which reads import.meta.env.
/// <reference types="vite/client" />
/**
 * All 43 MCP tools under Starkeep (AI-604), called in-process through the
 * Hono app's `POST /mcp`.
 *
 * Real: the Hono app, the local `verifyDelegation` check,
 * `createServerTransport` → `signedFetch`, the Starkeep DataLayer and row
 * client, `starkeep/handlers.ts`, the analysis functions. Stubbed: the app
 * credential, the cloud `verifyDelegation` (the platform's token check, which
 * core tests), and the data server (global `fetch`): every app table goes to
 * `createFakeTransport` over the manifest's tables, one per delegated user so
 * the cloud tests see per-user scoping.
 *
 * Parity: the same scenario is also loaded into a fake Supabase and the
 * Supabase handler set in `api/mcp.ts` is run over HTTP. Each parity test
 * asserts the expected text and that both backends return it byte for byte.
 * For the RPC-backed read tools the fake RPC answers with what Postgres
 * returns for the scenario, written out by hand below (not computed by the
 * analysis functions under test).
 *
 * The ride tools (AI-654, AI-889) run on the ride fixtures
 * (`src/analysis/rides/testFixtures.ts`), written to Starkeep through the
 * Starkeep DataLayer (AI-825) and copied, in Supabase column form, from the
 * resulting rows into the fake Supabase, so both backends hold the same ids.
 *
 * The ride plan tools (AI-895) run one sequence of calls against both backends
 * (`bothBackends`): each starts empty, plan ids come from NEW_IDS on both, and
 * section and repeat ids from the same counter, so the replies match byte for
 * byte, writes included.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import manifest from "../starkeep.manifest.json" with { type: "json" };
import { createFakeTransport, type FakeTable, type FakeTransport } from "../src/data/starkeep/fakeTransport.js";
import { withRideTables } from "../src/data/starkeep/rideTablesFake.js";
import { externalActivityId, RIDE_TABLES as RT, toSyncStateRow } from "../src/data/starkeep/rideRows.js";
import { createStarkeepDataLayer } from "../src/data/starkeep.js";
import type {
  ActivityStream, AthleteSettings, BodyWeight, DailyTrainingLoad, ExternalActivity, FtpHistoryEntry, SyncState,
} from "../src/types.js";
import { mcpHeaders, TEST_CREDS } from "./test-support.js";
import type { Transport } from "./serverTransport.js";
import { DEFAULT_ATHLETE_TIMEZONE, todayIn } from "../src/metrics/dates.js";

// ---- module stubs -------------------------------------------------------------

/** The delegation tokens the cloud tests issue, and whom each acts for. */
const delegations = vi.hoisted(() => new Map<string, { userId: string; mode: "read" | "readwrite" }>());
const created = vi.hoisted(() => ({ transports: [] as { delegation: string | null; transport: unknown }[] }));

vi.mock("@starkeep/app-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@starkeep/app-client")>();
  return {
    ...actual,
    loadAppCredentials: async () => TEST_CREDS,
    // Cloud: a token in `delegations` verifies, as a token the deployment
    // signed would. Local: the real check, which admits a loopback caller.
    verifyDelegation: async (req: Request) => {
      if (process.env.STARKEEP_APP_CLIENT_MODE !== "cloud") return actual.verifyDelegation(req);
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
      const d = token === undefined ? undefined : delegations.get(token);
      return d ? { surface: "cloud", userId: d.userId, delegationId: token, mode: d.mode, token } : null;
    },
  };
});

// Record every transport built, to prove one per request and never shared.
vi.mock("./serverTransport.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./serverTransport.js")>();
  return {
    ...actual,
    createServerTransport: (opts: { delegation?: string | null } = {}): Transport => {
      const transport = actual.createServerTransport(opts);
      created.transports.push({ delegation: opts.delegation ?? null, transport });
      return transport;
    },
  };
});

// The Supabase side: identity is not under test, the database is a fake.
vi.mock("../api/mcp-auth.js", () => ({
  // api/mcp.ts's HTTP-level token gate (AI-890) passes; identity is fixed below.
  checkBearer: async () => ({ ok: true }),
  resolveIdentity: async () => ({ ok: true, userId: "user-a", accessToken: "access-a" }),
}));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => sb.client }));
vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");

const { createApp } = await import("./server.js");
/**
 * The ride fixtures. testFixtures.ts reaches src/data/mock.ts, whose
 * extensionless imports tsconfig.starkeep.json (nodenext) cannot check, so the
 * module is loaded through a variable specifier and typed here.
 */
const RIDE_FIXTURES_MODULE = "../src/analysis/rides/testFixtures.js";
const { buildUuidRideFixtures } = (await import(/* @vite-ignore */ RIDE_FIXTURES_MODULE)) as {
  buildUuidRideFixtures(now: Date): {
    fixtures: {
      activities: ExternalActivity[];
      streams: ActivityStream[];
      bodyWeights: BodyWeight[];
      settings: AthleteSettings;
      ftpHistory: FtpHistoryEntry[];
      dailyLoad: DailyTrainingLoad[];
      syncState: SyncState[];
    };
  };
};
const { asPgTimestamptz } = await import("./handlers.js");
const { default: supabaseHandler } = await import("../api/mcp.js");

// ---- scenario -----------------------------------------------------------------

const P1 = "a0000000-0000-4000-8000-000000000001";
const D1 = "d0000000-0000-4000-8000-000000000001";
const D2 = "d0000000-0000-4000-8000-000000000002";
const D3 = "d0000000-0000-4000-8000-000000000003";
const E1 = "e0000000-0000-4000-8000-000000000001";
const E2 = "e0000000-0000-4000-8000-000000000002";
const E3 = "e0000000-0000-4000-8000-000000000003";
const E4 = "e0000000-0000-4000-8000-000000000004";
const E5 = "e0000000-0000-4000-8000-000000000005";
const E6 = "e0000000-0000-4000-8000-000000000006";
const S1 = "50000000-0000-4000-8000-000000000001";
const S2 = "50000000-0000-4000-8000-000000000002";
const S3 = "50000000-0000-4000-8000-000000000003";
const S4 = "50000000-0000-4000-8000-000000000004";
const S5 = "50000000-0000-4000-8000-000000000005";
const MISSING = "f0000000-0000-4000-8000-00000000ffff";
/** Ids handed out, in order, to rows created during a test (both backends). */
const NEW_IDS = [
  "c0000000-0000-4000-8000-000000000001",
  "c0000000-0000-4000-8000-000000000002",
  "c0000000-0000-4000-8000-000000000003",
  "c0000000-0000-4000-8000-000000000004",
];

const TS = (day: string) => `2026-${day}T00:00:00.000Z`;
const SCHEME = [
  { weight: 100, reps: 5 },
  { weight: 100, reps: 5 },
];

/**
 * One user's data, in Supabase column names (`deleted_at`, `target_sets` as
 * parsed jsonb). Loaded into the Starkeep fake with `archived_at` and
 * `target_sets` as JSON text.
 *
 * Program P1 holds D1 (done: S1 has sets) and D2 (not done), so D2 is next.
 * D3 is soft-deleted but S2 on it remains. E4 is soft-deleted. E5 is unused,
 * E6 has only scheme history.
 */
const SCENARIO = {
  programs: [{ id: P1, name: "Upper/Lower", created_at: TS("08-01"), deleted_at: null }],
  workout_days: [
    { id: D1, name: "Push", position: 0, program_id: P1, program_position: 0, created_at: TS("08-01"), deleted_at: null },
    { id: D2, name: "Pull", position: 1, program_id: P1, program_position: 1, created_at: TS("08-02"), deleted_at: null },
    { id: D3, name: "Old Legs", position: 2, program_id: null, program_position: null, created_at: TS("08-03"), deleted_at: TS("08-30") },
  ],
  exercises: [
    { id: E1, name: "bench press", cue: "Retract shoulder blades", default_sets: 3, default_rep_low: 5, default_rep_high: 8 },
    { id: E2, name: "Arnold Press", cue: "", default_sets: 3, default_rep_low: 10, default_rep_high: 12 },
    { id: E3, name: "Squat", cue: "Brace", default_sets: 5, default_rep_low: 3, default_rep_high: 5 },
    { id: E4, name: "Deadlift", cue: "", default_sets: 3, default_rep_low: 5, default_rep_high: 5, deleted_at: TS("08-20") },
    { id: E5, name: "Lateral Raise", cue: "", default_sets: 3, default_rep_low: 12, default_rep_high: 15 },
    { id: E6, name: "Good Morning", cue: "", default_sets: 3, default_rep_low: 8, default_rep_high: 10 },
  ].map((e, i) => ({ created_at: TS(`07-0${i + 1}`), deleted_at: null as string | null, ...e })),
  workout_day_exercises: [
    { id: "1e000000-0000-4000-8000-000000000001", workout_day_id: D1, exercise_id: E1, position: 0, target_sets: SCHEME },
    { id: "1e000000-0000-4000-8000-000000000002", workout_day_id: D1, exercise_id: E2, position: 1, target_sets: null },
    { id: "1e000000-0000-4000-8000-000000000003", workout_day_id: D2, exercise_id: E3, position: 0, target_sets: null },
  ],
  workout_day_exercise_scheme_history: [
    { id: "4e000000-0000-4000-8000-000000000001", workout_day_id: D1, exercise_id: E1, target_sets: SCHEME, recorded_at: TS("08-01") },
    { id: "4e000000-0000-4000-8000-000000000002", workout_day_id: D2, exercise_id: E6, target_sets: null, recorded_at: TS("08-02") },
  ],
  sessions: [
    { id: S1, workout_day_id: D1, performed_on: "2026-08-24", created_at: TS("08-24") },
    { id: S2, workout_day_id: D3, performed_on: "2026-08-26", created_at: TS("08-26") },
    { id: S3, workout_day_id: null, performed_on: "2026-08-27", created_at: TS("08-27") },
    { id: S4, workout_day_id: null, performed_on: "2026-09-02", created_at: TS("09-02") },
    { id: S5, workout_day_id: D1, performed_on: "2026-08-25", created_at: TS("08-25") },
  ],
  session_sets: [
    { id: "5e000000-0000-4000-8000-000000000001", session_id: S1, exercise_id: E1, set_number: 1, weight: 100, reps: 5 },
    { id: "5e000000-0000-4000-8000-000000000002", session_id: S1, exercise_id: E1, set_number: 2, weight: 100, reps: 5 },
    { id: "5e000000-0000-4000-8000-000000000003", session_id: S5, exercise_id: E2, set_number: 1, weight: 40, reps: 10 },
    { id: "5e000000-0000-4000-8000-000000000004", session_id: S2, exercise_id: E3, set_number: 1, weight: 140, reps: 5 },
    { id: "5e000000-0000-4000-8000-000000000005", session_id: S4, exercise_id: E3, set_number: 1, weight: 150, reps: 3 },
  ],
};
type TableName = keyof typeof SCENARIO;
type AnyRow = Record<string, unknown>;

/** The scenario as Starkeep rows. */
function toStarkeep(table: TableName, row: AnyRow): AnyRow {
  const out: AnyRow = { ...row };
  if ("deleted_at" in out) {
    out.archived_at = out.deleted_at;
    delete out.deleted_at;
  }
  if ("target_sets" in out) out.target_sets = out.target_sets === null ? null : JSON.stringify(out.target_sets);
  void table;
  return out;
}

// What Postgres returns for SCENARIO, by hand. jsonb prints keys shortest
// first ("reps" before "weight"); timestamptz prints as "+00:00".
const PG_SCHEME = [
  { reps: 5, weight: 100 },
  { reps: 5, weight: 100 },
];
const RPC_RESULTS: Record<string, unknown> = {
  progression_for_exercise: [
    { performed_on: "2026-08-24", sets: 2, top_weight: 100, volume: 1000 },
    { performed_on: "2026-08-25", sets: 1, top_weight: 40, volume: 400 },
  ],
  sets_for_exercise: [
    { performed_on: "2026-08-26", set_number: 1, weight: 140, reps: 5 },
    { performed_on: "2026-09-02", set_number: 1, weight: 150, reps: 3 },
  ],
  weekly_volume: [
    { week: "2026-08-24", sessions: 4, total_volume: 2100 },
    { week: "2026-08-31", sessions: 1, total_volume: 450 },
  ],
  training_gaps: [
    { performed_on: "2026-08-24", days_since_prev: null },
    { performed_on: "2026-08-25", days_since_prev: 1 },
    { performed_on: "2026-08-26", days_since_prev: 1 },
    { performed_on: "2026-08-27", days_since_prev: 1 },
    { performed_on: "2026-09-02", days_since_prev: 6 },
  ],
  get_day_templates: [
    {
      workout_day_id: D1, workout_day_name: "Push", workout_day_position: 0,
      program_id: P1, program_name: "Upper/Lower", program_position: 0, is_available: false,
      exercise_id: E1, exercise_name: "bench press", exercise_cue: "Retract shoulder blades", exercise_position: 0,
      target_sets: PG_SCHEME, uses_default_scheme: false, default_sets: 3, default_rep_low: 5, default_rep_high: 8,
      ride_plan_id: null,
    },
    {
      workout_day_id: D1, workout_day_name: "Push", workout_day_position: 0,
      program_id: P1, program_name: "Upper/Lower", program_position: 0, is_available: false,
      exercise_id: E2, exercise_name: "Arnold Press", exercise_cue: "", exercise_position: 1,
      target_sets: null, uses_default_scheme: true, default_sets: 3, default_rep_low: 10, default_rep_high: 12,
      ride_plan_id: null,
    },
    {
      workout_day_id: D2, workout_day_name: "Pull", workout_day_position: 1,
      program_id: P1, program_name: "Upper/Lower", program_position: 1, is_available: true,
      exercise_id: E3, exercise_name: "Squat", exercise_cue: "Brace", exercise_position: 0,
      target_sets: null, uses_default_scheme: true, default_sets: 5, default_rep_low: 3, default_rep_high: 5,
      ride_plan_id: null,
    },
  ],
  // start_date 2026-08-24, end_date 2026-08-26: S2's day D3 is deleted and still named.
  get_workout_history: [
    { session_id: S1, performed_on: "2026-08-24", workout_day_id: D1, workout_day_name: "Push", exercise_id: E1, exercise_name: "bench press", set_number: 1, weight: 100, reps: 5 },
    { session_id: S1, performed_on: "2026-08-24", workout_day_id: D1, workout_day_name: "Push", exercise_id: E1, exercise_name: "bench press", set_number: 2, weight: 100, reps: 5 },
    { session_id: S5, performed_on: "2026-08-25", workout_day_id: D1, workout_day_name: "Push", exercise_id: E2, exercise_name: "Arnold Press", set_number: 1, weight: 40, reps: 10 },
    { session_id: S2, performed_on: "2026-08-26", workout_day_id: D3, workout_day_name: "Old Legs", exercise_id: E3, exercise_name: "Squat", set_number: 1, weight: 140, reps: 5 },
  ],
  scheme_history_for_day_exercise: [{ target_sets: PG_SCHEME, recorded_at: "2026-08-01T00:00:00+00:00" }],
  // for D1: S1/E1 against H1's scheme, S5/E2 against E2's defaults (no history, no scheme).
  adherence_for_day: [
    {
      session_id: S1, performed_on: "2026-08-24", workout_day_id: D1, workout_day_name: "Push",
      exercise_id: E1, exercise_name: "bench press",
      actual_sets: 2, target_sets: 2, sets_status: "match",
      actual_avg_reps: 5, target_rep_low: 5, target_rep_high: 5, reps_status: "match",
      actual_top_weight: 100, target_weight: 100, weight_status: "match",
    },
    {
      session_id: S5, performed_on: "2026-08-25", workout_day_id: D1, workout_day_name: "Push",
      exercise_id: E2, exercise_name: "Arnold Press",
      actual_sets: 1, target_sets: 3, sets_status: "under",
      actual_avg_reps: 10, target_rep_low: 10, target_rep_high: 12, reps_status: "match",
      actual_top_weight: 40, target_weight: null, weight_status: null,
    },
  ],
};

// ---- fake Supabase (for api/mcp.ts) -----------------------------------------

const enUs = new Intl.Collator("en-US");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Just enough PostgREST query builder for src/data/supabase.ts and api/mcp.ts. */
class SbQuery implements PromiseLike<{ data: unknown; error: { message: string } | null }> {
  private filters: [string, unknown][] = [];
  private notNull: string[] = [];
  private bounds: [string, "gte" | "lte", unknown][] = [];
  private orders: { col: string; asc: boolean }[] = [];
  private limitN?: number;
  private rangeN?: [number, number];
  private mode: "list" | "single" | "maybeSingle" = "list";
  private castError?: string;
  constructor(
    private table: string,
    private op: "select" | "insert" | "update" | "delete",
    private payload?: AnyRow | AnyRow[],
  ) {}
  select() { return this; }
  eq(col: string, val: unknown) {
    // Every id column is a Postgres uuid: a malformed value fails the cast.
    if ((col === "id" || col.endsWith("_id")) && typeof val === "string" && !UUID.test(val)) {
      this.castError ??= `invalid input syntax for type uuid: "${val}"`;
    }
    this.filters.push([col, val]);
    return this;
  }
  is(col: string, val: unknown) { this.filters.push([col, val]); return this; }
  /** Only `.not(col, "is", null)` is used (api/mcp.ts's ride session read). */
  not(col: string, op: string, val: unknown) {
    if (op !== "is" || val !== null) throw new Error(`SbQuery.not(${col}, ${op}, ${String(val)}) is not supported`);
    this.notNull.push(col);
    return this;
  }
  gte(col: string, val: unknown) { this.bounds.push([col, "gte", val]); return this; }
  lte(col: string, val: unknown) { this.bounds.push([col, "lte", val]); return this; }
  /** Each call adds a sort key after the earlier ones, as PostgREST does. */
  order(col: string, opts?: { ascending?: boolean }) { this.orders.push({ col, asc: opts?.ascending ?? true }); return this; }
  limit(n: number) { this.limitN = n; return this; }
  /** Inclusive bounds; slices the rows, so readPages ends on an empty page. */
  range(from: number, to: number) { this.rangeN = [from, to]; return this; }
  single() { this.mode = "single"; return this; }
  maybeSingle() { this.mode = "maybeSingle"; return this; }

  /**
   * The rows a query reads. `ride_plan_heads` is the view (each live plan's latest version,
   * with plan_created_at); a ride_plan_versions select carries the `ride_plans!inner(...)`
   * embed, which `.is("ride_plans.deleted_at", null)` filters on.
   */
  private source(): AnyRow[] {
    const plans = new Map((sb.tables.ride_plans ?? []).map((p) => [p.id, p]));
    if (this.table === "ride_plan_heads") {
      const heads = new Map<unknown, AnyRow>();
      for (const v of sb.tables.ride_plan_versions ?? []) {
        const plan = plans.get(v.plan_id);
        if (!plan || plan.deleted_at != null) continue;
        const best = heads.get(v.plan_id);
        if (!best || (best.version as number) < (v.version as number)) heads.set(v.plan_id, { ...v, plan_created_at: plan.created_at });
      }
      return [...heads.values()];
    }
    const rows = sb.tables[this.table]!;
    if (this.table === "ride_plan_versions" && this.op === "select") {
      return rows.map((r) => {
        const plan = plans.get(r.plan_id);
        return { ...r, ride_plans: plan ? { created_at: plan.created_at, deleted_at: plan.deleted_at ?? null } : null };
      });
    }
    return rows;
  }

  private matched(): AnyRow[] {
    // A dotted column filters on an embedded row (`ride_plans.deleted_at`).
    const value = (r: AnyRow, c: string): unknown =>
      c.includes(".") ? c.split(".").reduce<unknown>((o, k) => (o as AnyRow | null | undefined)?.[k], r) : r[c];
    let out = this.source().filter(
      (r) =>
        this.filters.every(([c, v]) => (v === null ? value(r, c) == null : value(r, c) === v)) &&
        this.notNull.every((c) => value(r, c) != null) &&
        this.bounds.every(([c, op, v]) => {
          const x = r[c] as string | number;
          return op === "gte" ? x >= (v as string | number) : x <= (v as string | number);
        }),
    );
    if (this.orders.length) {
      out = out.slice().sort((a, b) => {
        for (const { col, asc } of this.orders) {
          const x = a[col];
          const y = b[col];
          // Postgres: ASC nulls last, DESC nulls first; text in en_US.
          if (x == null || y == null) {
            if (x == null && y == null) continue;
            return (x == null ? 1 : -1) * (asc ? 1 : -1);
          }
          const c = typeof x === "number" ? x - (y as number) : enUs.compare(String(x), String(y));
          if (c !== 0) return asc ? c : -c;
        }
        return 0;
      });
    }
    if (this.rangeN) out = out.slice(this.rangeN[0], this.rangeN[1] + 1);
    return this.limitN === undefined ? out : out.slice(0, this.limitN);
  }

  private finish(rows: AnyRow[]) {
    if (this.mode === "single") return rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { message: "JSON object requested, multiple (or no) rows returned" } };
    if (this.mode === "maybeSingle") return { data: rows[0] ?? null, error: null };
    return { data: rows, error: null };
  }

  private run() {
    if (this.castError) return { data: null, error: { message: this.castError } };
    const table = sb.tables[this.table]!;
    if (this.op === "select") return this.finish(this.matched());
    if (this.op === "delete") {
      const doomed = new Set(this.matched());
      sb.tables[this.table] = table.filter((r) => !doomed.has(r));
      return { data: null, error: null };
    }
    if (this.op === "update") {
      const hit = this.matched();
      for (const r of hit) Object.assign(r, this.payload);
      return this.finish(hit);
    }
    const inputs = Array.isArray(this.payload) ? this.payload : [this.payload!];
    const inserted = inputs.map((input) => {
      // Column defaults from supabase/migrations: position 0, nullable columns null.
      // ride_plan_versions has no id of its own: its key is (plan_id, version).
      const row: AnyRow =
        this.table === "ride_plan_versions"
          ? { created_at: new Date().toISOString(), ...input }
          : { id: sb.nextId(), position: 0, deleted_at: null, created_at: new Date().toISOString(), ...input };
      table.push(row);
      return row;
    });
    return this.finish(inserted);
  }

  then<A = { data: unknown; error: { message: string } | null }, B = never>(
    ok?: ((v: { data: unknown; error: { message: string } | null }) => A | PromiseLike<A>) | null,
    fail?: ((e: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    return Promise.resolve(this.run()).then(ok, fail);
  }
}

const sb = {
  tables: {} as Record<string, AnyRow[]>,
  ids: [] as string[],
  nextId(): string {
    const id = sb.ids.shift();
    if (!id) throw new Error("fake Supabase ran out of ids");
    return id;
  },
  client: {
    from: (table: string) => ({
      select: () => new SbQuery(table, "select"),
      insert: (payload: AnyRow | AnyRow[]) => new SbQuery(table, "insert", payload),
      update: (payload: AnyRow) => new SbQuery(table, "update", payload),
      delete: () => new SbQuery(table, "delete"),
    }),
    rpc: async (name: string) => ({ data: structuredClone(RPC_RESULTS[name]), error: null }),
  },
};

// ---- fake data server (for Starkeep) -----------------------------------------

// withRideTables: AI-824 declares the ride tables in the manifest; until it lands, its declaration's copy.
const SCHEMA = withRideTables(manifest.infraRequirements.appSpecificSyncable.tables as FakeTable[]);

/** App tables per delegated user (null: local mode). */
let stores: Map<string | null, FakeTransport>;
/** Every app-table request the data server received, with its `X-Starkeep-Delegation`. */
let dataRequests: { method: string; path: string; delegation: string | null }[];
const realFetch = globalThis.fetch;

function store(userId: string | null): FakeTransport {
  let s = stores.get(userId);
  if (!s) {
    s = createFakeTransport(SCHEMA);
    stores.set(userId, s);
  }
  return s;
}

function seedStarkeep(s: FakeTransport): void {
  for (const table of Object.keys(SCENARIO) as TableName[]) {
    s.tables[table] = (structuredClone(SCENARIO[table]) as AnyRow[]).map((r) => toStarkeep(table, r));
  }
}

/** The ride tables api/mcp.ts's ride tools read; empty unless a test seeds rides ({@link seedRides}). */
const RIDE_TABLES = [
  "external_activities",
  "activity_streams",
  "body_weights",
  "athlete_settings",
  "ftp_history",
  "daily_training_load",
  "sync_state",
];

/** The ride rows in Supabase column form that seedSupabase loads; set by seedRides. */
let supabaseRides: Record<string, AnyRow[]> = {};

function seedSupabase(): void {
  sb.tables = structuredClone(SCENARIO) as unknown as Record<string, AnyRow[]>;
  for (const t of RIDE_TABLES) sb.tables[t] = structuredClone(supabaseRides[t] ?? []);
  sb.tables.ride_plans = [];
  sb.tables.ride_plan_versions = [];
  sb.ids = [...NEW_IDS];
}

/** The JSON-in-text columns per ride table (decision 2), jsonb / arrays on Supabase. */
const RIDE_JSON_COLUMNS: Record<string, string[]> = {
  external_activities: ["provider_payload", "power_curve", "best_efforts"],
  activity_streams: ["values"],
  body_weights: ["provider_payload"],
  daily_training_load: ["tss_by_source"],
  sync_state: ["cursor"],
};

/**
 * Writes the ride fixtures (dated relative to now) to the local Starkeep store
 * through the Starkeep DataLayer, then gives the fake Supabase the same rows
 * with JSON text parsed back, so both backends answer from the same data and
 * the same activity ids. sync_state has no DataLayer write (the sync owns
 * it), so its rows go in through the shared row mapper.
 */
async function seedRides(): Promise<void> {
  const { fixtures } = buildUuidRideFixtures(new Date());
  const s = store(null);
  const db = createStarkeepDataLayer(s.transport);
  const key = new Map(fixtures.activities.map((a) => [a.id, externalActivityId(a.source, a.sourceId)]));
  await db.upsertExternalActivities(
    fixtures.activities.map(({ id: _id, syncedAt: _syncedAt, ...a }) => ({
      ...a,
      pairedActivityId: a.pairedActivityId === null ? null : key.get(a.pairedActivityId)!,
      providerPayload: { fixture: a.sourceId },
    })),
  );
  const streams = new Map<string, typeof fixtures.streams>();
  for (const st of fixtures.streams) streams.set(st.activityId, [...(streams.get(st.activityId) ?? []), st]);
  for (const [id, list] of streams) await db.replaceActivityStreams(key.get(id)!, list.map(({ activityId: _a, ...st }) => st));
  await db.upsertBodyWeights(fixtures.bodyWeights.map(({ id: _id, ...w }) => ({ ...w, providerPayload: { fixture: w.sourceId } })));
  await db.saveAthleteSettings(fixtures.settings);
  for (const { id: _id, ...e } of fixtures.ftpHistory) await db.addFtpHistoryEntry(e);
  await db.upsertDailyTrainingLoad(fixtures.dailyLoad);
  const now = new Date().toISOString();
  s.tables[RT.syncState] = fixtures.syncState.map((st) => toSyncStateRow(st, { now }));

  supabaseRides = {};
  for (const t of RIDE_TABLES) {
    supabaseRides[t] = s.tables[t]!.map((r) => {
      const out: AnyRow = { ...r };
      for (const c of RIDE_JSON_COLUMNS[t] ?? []) out[c] = r[c] === null ? null : JSON.parse(r[c] as string);
      return out;
    });
  }
  seedSupabase();
}

async function dataServerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.origin !== new URL(TEST_CREDS.dataServerUrl).origin) return realFetch(input, init);
  const delegation = new Headers(init?.headers).get("x-starkeep-delegation");
  const method = (init?.method ?? "GET").toUpperCase();
  dataRequests.push({ method, path: url.pathname + url.search, delegation });
  // The cloud data plane scopes rows to the delegation's user.
  const userId = delegation === null ? null : (delegations.get(delegation)?.userId ?? "unknown");
  return store(userId).transport(url.pathname + url.search, { method, body: init?.body });
}

// ---- callers --------------------------------------------------------------------

interface ToolReply {
  content: { type: string; text: string }[];
  isError?: boolean;
}

let app: ReturnType<typeof createApp>;
let rpcId = 0;

function toolCall(name: string, args?: Record<string, unknown>) {
  return JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, ...(args ? { arguments: args } : {}) } });
}

/** Every tool called through the Starkeep app in this file; the last test checks all 43. */
const called = new Set<string>();

/** Calls a tool locally, or in the cloud as the holder of `token`. */
async function callStarkeep(name: string, args?: Record<string, unknown>, token?: string): Promise<ToolReply> {
  called.add(name);
  const res = await app.request("/mcp", { method: "POST", headers: mcpHeaders(token), body: toolCall(name, args) });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result?: ToolReply; error?: unknown };
  expect(body.error).toBeUndefined();
  return body.result!;
}

let supabaseServer: Server;
let supabaseUrl: string;

function withJsonBody(req: IncomingMessage): Promise<IncomingMessage & { body?: unknown }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const out = req as IncomingMessage & { body?: unknown };
      if (raw) out.body = JSON.parse(raw);
      resolve(out);
    });
    req.on("error", reject);
  });
}

async function callSupabase(name: string, args?: Record<string, unknown>): Promise<ToolReply> {
  const res = await realFetch(supabaseUrl, { method: "POST", headers: mcpHeaders("supabase-token"), body: toolCall(name, args) });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result?: ToolReply; error?: unknown };
  expect(body.error).toBeUndefined();
  return body.result!;
}

const text = (r: ToolReply) => r.content[0]!.text;
const json = (data: unknown) => JSON.stringify(data, null, 2);

/** Calls one tool on both backends over the same scenario; returns the Starkeep reply after asserting they match. */
async function parity(name: string, args?: Record<string, unknown>): Promise<ToolReply> {
  seedSupabase();
  const supabase = await callSupabase(name, args);
  const starkeep = await callStarkeep(name, args);
  expect(text(starkeep)).toBe(text(supabase));
  expect(!!starkeep.isError).toBe(!!supabase.isError);
  return starkeep;
}

/**
 * The Starkeep DataLayer's crypto.randomUUID hands out NEW_IDS in order, as
 * the fake Supabase does. Only calls from src/data/starkeep.ts: the SDK and
 * the HTTP stack draw uuids of their own.
 */
function fixIds(): void {
  const ids = [...NEW_IDS];
  const original = crypto.randomUUID.bind(crypto);
  vi.spyOn(crypto, "randomUUID").mockImplementation(() =>
    new Error().stack?.includes("src/data/starkeep.ts")
      ? (ids.shift() as `${string}-${string}-${string}-${string}-${string}`)
      : original(),
  );
}

// ---- lifecycle ----------------------------------------------------------------

beforeAll(async () => {
  supabaseServer = createServer((req, res) => {
    withJsonBody(req).then((r) => supabaseHandler(r, res)).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => supabaseServer.listen(0, "127.0.0.1", resolve));
  supabaseUrl = `http://127.0.0.1:${(supabaseServer.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => supabaseServer.close(() => resolve()));
});

beforeEach(() => {
  delete process.env.STARKEEP_APP_CLIENT_MODE;
  delegations.clear();
  created.transports.length = 0;
  stores = new Map();
  dataRequests = [];
  seedStarkeep(store(null));
  supabaseRides = {};
  seedSupabase();
  vi.stubGlobal("fetch", dataServerFetch);
  app = createApp();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.STARKEEP_APP_CLIENT_MODE;
});

const local = () => store(null).tables;

// ---- read tools -----------------------------------------------------------------

describe("read tools: same text as api/mcp.ts's RPCs", () => {
  it("progression_for_exercise matches names with ILIKE (case-insensitive, partial)", async () => {
    const r = await parity("progression_for_exercise", { exercise_name: "press" });
    expect(text(r)).toBe(json(RPC_RESULTS.progression_for_exercise));
  });

  it("sets_for_exercise", async () => {
    const r = await parity("sets_for_exercise", { exercise_name: "squat" });
    expect(text(r)).toBe(json(RPC_RESULTS.sets_for_exercise));
  });

  it("weekly_volume counts set-less sessions and sessions on deleted days", async () => {
    const r = await parity("weekly_volume");
    expect(text(r)).toBe(json(RPC_RESULTS.weekly_volume));
  });

  it("training_gaps", async () => {
    const r = await parity("training_gaps", {});
    expect(text(r)).toBe(json(RPC_RESULTS.training_gaps));
  });

  it("get_day_templates drops the deleted day and prints target_sets as jsonb does", async () => {
    const r = await parity("get_day_templates");
    // AI-899: each row gains ride_plan_name after the RPC's ride_plan_id (no day has a plan).
    expect(text(r)).toBe(json((RPC_RESULTS.get_day_templates as AnyRow[]).map((row) => ({ ...row, ride_plan_name: null }))));
    expect(text(r)).not.toContain("Old Legs");
  });

  // AI-898: a session with completed_at and no sets (a finished ride) completes
  // its day, and each row carries the day's ride_plan_id. Starkeep only: the
  // fake RPC answers with hand-written rows, so this is not a parity test.
  it("get_day_templates counts a finished ride as done and returns the day's ride_plan_id", async () => {
    const t = local();
    const ridePlan = "a1000000-0000-4000-8000-000000000001";
    t.workout_days.find((d) => d.id === D2)!.ride_plan_id = ridePlan;
    const before = JSON.parse(text(await callStarkeep("get_day_templates"))) as Record<string, unknown>[];
    expect(before.map((r) => [r.workout_day_id, r.is_available, r.ride_plan_id])).toEqual([
      [D1, false, null],
      [D1, false, null],
      [D2, true, ridePlan],
    ]);
    t.sessions.push({
      id: "50000000-0000-4000-8000-000000000006", workout_day_id: D2, performed_on: "2026-09-03",
      created_at: TS("09-03"), ride_plan_id: ridePlan, ride_plan_version: 1, completed_at: TS("09-03"),
    });
    const after = JSON.parse(text(await callStarkeep("get_day_templates"))) as Record<string, unknown>[];
    // D1 and D2 both done: the program has no next day, so neither is available.
    expect(after.map((r) => [r.workout_day_id, r.is_available])).toEqual([
      [D1, false],
      [D1, false],
      [D2, false],
    ]);
  });

  it("get_workout_history keeps the deleted day's sessions and name", async () => {
    const r = await parity("get_workout_history", { start_date: "2026-08-24", end_date: "2026-08-26" });
    expect(text(r)).toBe(json(RPC_RESULTS.get_workout_history));
    expect(text(r)).toContain('"workout_day_name": "Old Legs"');
  });

  // AI-899: a ride session's rows carry ride_plan_id, ride_plan_version and completed_at.
  // AI-904: S6 is ride-only, so its set-less row becomes one session entry, with no set
  // fields, named as a plan not among the live ones (none is seeded here).
  it("get_workout_history lists a ride-only session as one entry with its plan, version ridden and completed_at", async () => {
    const S6 = "50000000-0000-4000-8000-000000000006";
    const plan = "a1000000-0000-4000-8000-000000000001";
    seedSupabase();
    sb.tables.sessions!.push({
      id: S6, workout_day_id: D2, performed_on: "2026-08-25", created_at: TS("08-25"),
      ride_plan_id: plan, ride_plan_version: 2, completed_at: "2026-08-25T18:30:00.5+00:00",
    });
    local().sessions!.push({
      id: S6, workout_day_id: D2, performed_on: "2026-08-25", created_at: TS("08-25"),
      ride_plan_id: plan, ride_plan_version: 2, completed_at: "2026-08-25T18:30:00.500Z",
    });
    // What Postgres returns: S6 has no sets, so one row with null set columns, after S5.
    const pgRows = structuredClone(RPC_RESULTS.get_workout_history) as AnyRow[];
    const s6Row = {
      session_id: S6, performed_on: "2026-08-25", workout_day_id: D2, workout_day_name: "Pull",
      exercise_id: null, exercise_name: null, set_number: null, weight: null, reps: null,
    };
    pgRows.splice(3, 0, s6Row);
    vi.spyOn(sb.client, "rpc").mockImplementation(async (name: string) => ({
      data: name === "get_workout_history" ? structuredClone(pgRows) : structuredClone(RPC_RESULTS[name]),
      error: null,
    }));
    const args = { start_date: "2026-08-24", end_date: "2026-08-26" };
    const supabase = await callSupabase("get_workout_history", args);
    const starkeep = await callStarkeep("get_workout_history", args);
    expect(text(starkeep)).toBe(text(supabase));
    const expected = [...(RPC_RESULTS.get_workout_history as AnyRow[])];
    expected.splice(3, 0, {
      session_id: S6, performed_on: "2026-08-25", workout_day_id: D2, workout_day_name: "Pull",
      ride_plan_id: plan, ride_plan_name: "(deleted plan)", ride_plan_version: 2, completed_at: "2026-08-25T18:30:00.5+00:00",
    });
    expect(text(starkeep)).toBe(json(expected));
    // With an exercise_name filter the set-less row is not returned, so neither is the ride.
    const filtered = await callStarkeep("get_workout_history", { ...args, exercise_name: "press" });
    expect(text(filtered)).not.toContain(S6);
  });

  it("get_workout_history bounds the session read by the date range", async () => {
    await callStarkeep("get_workout_history", { start_date: "2026-08-24", end_date: "2026-08-26" });
    const sessionsRead = dataRequests.find((r) => r.path.startsWith("/app-data/db/sessions"))!;
    expect(new URL(sessionsRead.path, "http://x").searchParams.get("where")).toBe(
      JSON.stringify({ performed_on: { gte: "2026-08-24", lte: "2026-08-26" } }),
    );
  });

  it("get_workout_history with no arguments object at all (defaulted to {}, as api/mcp.ts does)", async () => {
    const r = await callStarkeep("get_workout_history");
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(text(r))).toHaveLength(6);
  });

  it("get_workout_history filters by a literal exercise name substring", async () => {
    const r = await callStarkeep("get_workout_history", { exercise_name: "PRESS" });
    expect((JSON.parse(text(r)) as { exercise_name: string }[]).map((x) => x.exercise_name)).toEqual([
      "bench press",
      "bench press",
      "Arnold Press",
    ]);
  });

  it("scheme_history_for_day_exercise prints recorded_at as timestamptz", async () => {
    const r = await parity("scheme_history_for_day_exercise", { workout_day_id: D1, exercise_id: E1 });
    expect(text(r)).toBe(json(RPC_RESULTS.scheme_history_for_day_exercise));
  });

  it("scheme_history_for_day_exercise with a malformed id fails with Postgres's uuid error", async () => {
    const r = await callStarkeep("scheme_history_for_day_exercise", { workout_day_id: "Push", exercise_id: E1 });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe('scheme_history_for_day_exercise failed: invalid input syntax for type uuid: "Push"');
  });

  it("adherence_for_day", async () => {
    const r = await parity("adherence_for_day", { workout_day_id: D1 });
    expect(text(r)).toBe(json(RPC_RESULTS.adherence_for_day));
  });

  it("a data-plane failure is a tool error, not a JSON-RPC error", async () => {
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === "/app-data/db/sessions") return Response.json({ error: "boom" }, { status: 500 });
      return dataServerFetch(input, init);
    });
    const r = await callStarkeep("training_gaps");
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("training_gaps failed: Starkeep row API 500 on sessions: boom");
  });

  it("asPgTimestamptz formats like PostgREST", () => {
    expect(asPgTimestamptz("2026-08-01T00:00:00.000Z")).toBe("2026-08-01T00:00:00+00:00");
    expect(asPgTimestamptz("2026-08-01T00:00:00.120Z")).toBe("2026-08-01T00:00:00.12+00:00");
    expect(asPgTimestamptz("2026-08-01")).toBe("2026-08-01");
  });
});

// ---- exercises ----------------------------------------------------------------

describe("ride analytics tools (AI-654): same text over the ride fixtures", () => {
  // Pin the clock (Date only, at the real now so tokens stay valid) so both backends
  // compute "today" from the same instant; the fixtures are dated relative to it.
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await seedRides();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // as_of is the athlete-zone date (AI-670), not the UTC one.
  const today = () => todayIn(DEFAULT_ATHLETE_TIMEZONE, Date.now());
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

  it("the fixtures are on Starkeep as rows written by the DataLayer", () => {
    const t = local();
    expect(t.external_activities!.length).toBeGreaterThan(50);
    expect(t.external_activities!.every((r) => r.id === `${r.source}:${r.source_id}`)).toBe(true);
    expect(t.activity_streams!.length).toBe(8);
    expect(t.body_weights!.length).toBeGreaterThan(100);
    expect(t.athlete_settings).toEqual([expect.objectContaining({ id: "settings", manual_ftp_w: 250 })]);
    expect(t.ftp_history!.length).toBe(3);
    expect(t.daily_training_load!.length).toBeGreaterThan(100);
    expect(t.sync_state!.map((r) => r.id).sort()).toEqual(["garmin_activities", "garmin_weight", "peloton"]);
  });

  it("list_activities", async () => {
    const r = await parity("list_activities", { source: "peloton", limit: 5 });
    const { activities } = JSON.parse(text(r)) as { activities: { id: string }[] };
    expect(activities).toHaveLength(5);
    expect(activities.every((a) => a.id.startsWith("peloton:"))).toBe(true);
  });

  it("list_activities over a date range", async () => {
    const r = await parity("list_activities", { start_date: day(-30), end_date: day(-7) });
    expect(JSON.parse(text(r)).activities.length).toBeGreaterThan(0);
  });

  it("get_activity: unknown id is 'Activity not found' on both", async () => {
    const r = await parity("get_activity", { activity_id: MISSING });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("Activity not found");
  });

  it("get_activity: malformed id", async () => {
    const r = await parity("get_activity", { activity_id: "ride-outdoor-1" });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe('get_activity failed: expected a UUID for activity_id, got "ride-outdoor-1".');
  });

  it("get_activity: a Starkeep activity id is refused by the UUID check (AI-835 lifts it)", async () => {
    const id = local().external_activities![0]!.id as string;
    const r = await parity("get_activity", { activity_id: id });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe(`get_activity failed: expected a UUID for activity_id, got "${id}".`);
  });

  it("get_activity_streams: unknown id is 'Activity not found' on both", async () => {
    const r = await parity("get_activity_streams", { activity_id: MISSING, streams: ["watts"] });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("Activity not found");
  });

  it("activity_stats", async () => {
    const r = await parity("activity_stats");
    const s = JSON.parse(text(r));
    expect(s.as_of).toBe(today());
    expect(s.all_time.count).toBeGreaterThan(0);
    expect(s.best_efforts).toHaveLength(15);
    expect(s.power_bests.some((p: { watts: unknown }) => p.watts !== null)).toBe(true);
  });

  it("activity_stats: between 00:00Z and New York midnight as_of is the New York date (AI-670)", async () => {
    vi.setSystemTime(new Date("2026-11-12T02:00:00Z"));
    const r = await parity("activity_stats");
    expect(JSON.parse(text(r)).as_of).toBe("2026-11-11");
  });

  it("training_load", async () => {
    const r = await parity("training_load", { days: 30 });
    const t = JSON.parse(text(r));
    expect(t.days.length).toBeGreaterThan(0);
    expect(t.week_start).toBe("monday");
  });

  it("power_curve", async () => {
    const r = await parity("power_curve", { window_days: 90 });
    const p = JSON.parse(text(r));
    expect(p.points.length).toBeGreaterThan(0);
    expect(p.ftp_w).toBe(250);
  });

  it("weight_history", async () => {
    const r = await parity("weight_history");
    expect(JSON.parse(text(r)).weigh_ins.length).toBeGreaterThan(0);
  });

  it("sync_status", async () => {
    const r = await parity("sync_status");
    expect(JSON.parse(text(r)).sources.map((x: { source: string }) => x.source)).toEqual(["garmin_activities", "garmin_weight", "peloton"]);
  });

  it("an input error reads the same on both", async () => {
    const r = await parity("list_activities", { start_date: day(1), end_date: "yesterday" });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe('list_activities failed: end_date must be a date (YYYY-MM-DD), got "yesterday".');
  });
});

describe("ride plan tools (AI-895): same text on both backends, writes included", () => {
  /** A section/repeat id draw: the counter in the first 12 hex digits, which defaultIdGenerator reads. */
  const counterUuid = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
  let sectionDraws = 0;

  // The ride fixtures give both backends the same FTP (manual 250 W); the clock is pinned
  // (Date only, frozen) so created_at is the same instant on both.
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await seedRides();
    // Plan ids: NEW_IDS in order on Starkeep, as the fake Supabase hands them out. Section and
    // repeat ids: one counter, restarted before each backend's call (see bothBackends).
    const planIds = [...NEW_IDS];
    const original = crypto.randomUUID.bind(crypto);
    vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      const stack = new Error().stack ?? "";
      if (stack.includes("src/data/starkeep/ridePlans.ts")) return planIds.shift() as `${string}-${string}-${string}-${string}-${string}`;
      if (stack.includes("src/ridePlans/ids.ts")) return counterUuid(++sectionDraws) as `${string}-${string}-${string}-${string}-${string}`;
      return original();
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Calls one tool on Supabase, then on Starkeep, each over its own store as earlier calls left it; asserts the same reply. */
  async function bothBackends(name: string, args?: Record<string, unknown>): Promise<ToolReply> {
    const draws = sectionDraws;
    const supabase = await callSupabase(name, args);
    sectionDraws = draws;
    const starkeep = await callStarkeep(name, args);
    expect(text(starkeep)).toBe(text(supabase));
    expect(!!starkeep.isError).toBe(!!supabase.isError);
    return starkeep;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const reply = (r: ToolReply): any => {
    expect(r.isError, text(r)).toBeFalsy();
    return JSON.parse(text(r));
  };

  const ZONE_4 = {
    format: 1,
    items: [
      { type: "section", name: "Warmup: easy", duration_s: 120, power: { kind: "zone", zone: 1 } },
      { type: "section", name: "Warmup: settle in", duration_s: 300, power: { kind: "zone", zone: 2 } },
      { type: "section", name: "Warmup: build", duration_s: 120, power: { kind: "zone", zone: 3 } },
      { type: "section", name: "Warmup: ease off", duration_s: 60, power: { kind: "zone", zone: 2 } },
      { type: "section", name: "Warmup: get ready", duration_s: 60, power: { kind: "zone", zone: 1 } },
      {
        type: "repeat",
        count: 7,
        skip_last: 1,
        items: [
          { type: "section", name: "Effort", duration_s: 300, power: { kind: "zone", zone: 4 }, cue: "Settle in" },
          { type: "section", name: "Rest", duration_s: 120, power: { kind: "zone", zone: 1 }, cadence: { min_rpm: 85, max_rpm: 95 } },
        ],
      },
      { type: "section", name: "Cooldown", duration_s: 120, power: { kind: "zone", zone: 1 } },
    ],
  };
  const SPIN = { format: 1, items: [{ type: "section", name: "Spin", duration_s: 1200, cadence: { min_rpm: 85, max_rpm: 95 } }] };

  it("create_ride_plan and get_ride_plan", async () => {
    const created = reply(await bothBackends("create_ride_plan", { name: "Zone 4 intervals", definition: ZONE_4 }));
    expect(created).toMatchObject({ saved: true, plan_id: NEW_IDS[0], version: 1, change: "create", ftp_w: 250, total_s: 3600 });
    expect(created.items[5].items[0].target.watts).toBe("228–264 W");
    // Stored on both: Starkeep through its DataLayer, Supabase through src/data/supabase.ts.
    expect(local().ride_plans!.map((r) => r.id)).toEqual([NEW_IDS[0]]);
    expect(local().ride_plan_versions!.map((r) => r.id)).toEqual([`${NEW_IDS[0]}:1`]);
    expect(sb.tables.ride_plan_versions!.map((r) => [r.plan_id, r.version])).toEqual([[NEW_IDS[0], 1]]);

    const got = reply(await bothBackends("get_ride_plan", { plan_id: NEW_IDS[0] }));
    const { saved: _saved, ...plan } = created;
    expect(got).toEqual(plan);
    expect(reply(await bothBackends("get_ride_plan", { plan_id: NEW_IDS[0], version: 1 }))).toEqual(plan);
  });

  it("create_ride_plan: a dry run and an invalid plan save nothing on either", async () => {
    expect(reply(await bothBackends("create_ride_plan", { name: "Try", definition: SPIN, dry_run: true }))).toMatchObject({
      saved: false,
      plan_id: null,
    });
    const bad = await bothBackends("create_ride_plan", { name: "Bad", definition: { format: 1, items: [{ type: "section", duration_s: 0 }] } });
    expect(text(bad)).toBe(
      "create_ride_plan failed: the plan is not valid, so nothing was saved (1 problem):\n- section items[0]: duration_s must be at least 1",
    );
    expect(local().ride_plans ?? []).toEqual([]);
    expect(sb.tables.ride_plans).toEqual([]);
  });

  it("edit_ride_plan: one op sets every rest to 90 s; a bad op and a conflict read the same", async () => {
    const created = reply(await bothBackends("create_ride_plan", { name: "Zone 4 intervals", definition: ZONE_4 }));
    const rest = created.items[5].items[1].id;
    const edited = reply(
      await bothBackends("edit_ride_plan", { plan_id: NEW_IDS[0], ops: [{ op: "update", id: rest, set: { duration_s: 90 } }], expected_version: 1 }),
    );
    expect(edited).toMatchObject({ saved: true, version: 2, change: "edit", total_s: 3420, total_time: "57:00" });

    const badOp = await bothBackends("edit_ride_plan", { plan_id: NEW_IDS[0], ops: [{ op: "remove", id: "s_nope" }] });
    expect(text(badOp)).toBe("edit_ride_plan failed: the edit is not valid, so nothing was saved (1 problem):\n- ops[0]: no section or repeat with id s_nope");

    const stale = await bothBackends("edit_ride_plan", {
      plan_id: NEW_IDS[0],
      ops: [{ op: "update", id: rest, set: { duration_s: 60 } }],
      expected_version: 1,
    });
    expect(text(stale)).toBe(
      `edit_ride_plan failed: Ride plan ${NEW_IDS[0]} is at version 2, not 1: it changed since it was read. Read version 2 and apply the change to it.`,
    );

    // An insert draws a new section id on each backend: the same id on both.
    const inserted = reply(
      await bothBackends("edit_ride_plan", {
        plan_id: NEW_IDS[0],
        ops: [{ op: "insert", parent_id: null, index: 0, item: { type: "section", name: "Spin up", duration_s: 60 } }],
        dry_run: true,
      }),
    );
    expect(inserted).toMatchObject({ saved: false, version: 3, total_s: 3480 });
    expect(local().ride_plan_versions!.map((r) => r.version).sort()).toEqual([1, 2]);
    expect(sb.tables.ride_plan_versions!.map((r) => r.version).sort()).toEqual([1, 2]);
  });

  it("list_ride_plans, list_ride_plan_versions, copy, rename, restore and delete", async () => {
    reply(await bothBackends("create_ride_plan", { name: "Zone 4 intervals", definition: ZONE_4 }));
    vi.setSystemTime(Date.now() + 60_000);
    reply(await bothBackends("create_ride_plan", { name: "Recovery spin", definition: SPIN }));

    const { plans } = reply(await bothBackends("list_ride_plans"));
    expect(plans.map((p: { plan_id: string; name: string; total_time: string }) => [p.plan_id, p.name, p.total_time])).toEqual([
      [NEW_IDS[1], "Recovery spin", "20:00"],
      [NEW_IDS[0], "Zone 4 intervals", "1:00:00"],
    ]);

    expect(reply(await bothBackends("rename_ride_plan", { plan_id: NEW_IDS[1], name: "Easy spin" }))).toMatchObject({ version: 2, change: "rename" });
    expect(reply(await bothBackends("restore_ride_plan_version", { plan_id: NEW_IDS[1] }))).toMatchObject({
      version: 3,
      name: "Recovery spin",
      change: "restore v1",
    });
    const { versions } = reply(await bothBackends("list_ride_plan_versions", { plan_id: NEW_IDS[1] }));
    expect(versions.map((v: { version: number; change: string }) => [v.version, v.change])).toEqual([
      [3, "restore v1"],
      [2, "rename"],
      [1, "create"],
    ]);
    expect(reply(await bothBackends("copy_ride_plan", { plan_id: NEW_IDS[1], version: 2 }))).toMatchObject({
      plan_id: NEW_IDS[2],
      name: "Easy spin (copy)",
      change: `copy of ${NEW_IDS[1]} v2`,
    });

    const deleted = reply(await bothBackends("delete_ride_plan", { plan_id: NEW_IDS[1] }));
    expect(deleted).toMatchObject({ deleted: true, versions_kept: 3 });
    expect(reply(await bothBackends("list_ride_plans")).plans.map((p: { plan_id: string }) => p.plan_id)).toEqual([NEW_IDS[2], NEW_IDS[0]]);
    expect(text(await bothBackends("get_ride_plan", { plan_id: NEW_IDS[1] }))).toBe(`Ride plan ${NEW_IDS[1]} not found`);
    expect(text(await bothBackends("get_ride_plan", { plan_id: "Recovery spin" }))).toBe(
      'get_ride_plan failed: expected a UUID for plan_id, got "Recovery spin".',
    );
  });

  /** The fake RPC's get_day_templates rows (what Postgres returns), with D2 running `planId`. */
  function rpcWithRideDay(planId: string): void {
    const rows = (structuredClone(RPC_RESULTS.get_day_templates) as AnyRow[]).map((r) =>
      r.workout_day_id === D2 ? { ...r, ride_plan_id: planId } : r,
    );
    vi.spyOn(sb.client, "rpc").mockImplementation(async (name: string) => ({
      data: name === "get_day_templates" ? structuredClone(rows) : structuredClone(RPC_RESULTS[name]),
      error: null,
    }));
  }
  const ridePlanColumns = (rows: AnyRow[]) => rows.map((r) => [r.workout_day_id, r.ride_plan_id, r.ride_plan_name]);

  // AI-899
  it("set_day_ride_plan sets, renames through, refuses the delete, and clears a day's ride plan; get_day_templates shows it", async () => {
    reply(await bothBackends("create_ride_plan", { name: "Zone 4 intervals", definition: ZONE_4 }));
    const plan = NEW_IDS[0];
    // An upper-case id names the same plan; the reply and the stored id are lower case.
    expect(reply(await bothBackends("set_day_ride_plan", { day_id: D2, ride_plan_id: plan.toUpperCase() }))).toEqual({
      id: D2, name: "Pull", position: 1, ride_plan_id: plan,
    });
    expect(local().workout_days!.find((d) => d.id === D2)!.ride_plan_id).toBe(plan);
    expect(sb.tables.workout_days!.find((d) => d.id === D2)!.ride_plan_id).toBe(plan);

    rpcWithRideDay(plan);
    const templates = reply(await bothBackends("get_day_templates"));
    expect(ridePlanColumns(templates)).toEqual([
      [D1, null, null],
      [D1, null, null],
      [D2, plan, "Zone 4 intervals"],
    ]);
    // ride_plan_name is the last key, after the RPC's ride_plan_id.
    expect(Object.keys(templates[2]).slice(-2)).toEqual(["ride_plan_id", "ride_plan_name"]);

    // The name is the head version's.
    reply(await bothBackends("rename_ride_plan", { plan_id: plan, name: "Hard intervals" }));
    expect(ridePlanColumns(reply(await bothBackends("get_day_templates")))[2]).toEqual([D2, plan, "Hard intervals"]);

    // A plan a live day runs cannot be deleted.
    const refused = await bothBackends("delete_ride_plan", { plan_id: plan });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("clear it with set_day_ride_plan first");

    expect(reply(await bothBackends("set_day_ride_plan", { day_id: D2, ride_plan_id: null }))).toEqual({
      id: D2, name: "Pull", position: 1, ride_plan_id: null,
    });
    expect(local().workout_days!.find((d) => d.id === D2)!.ride_plan_id).toBeNull();
    reply(await bothBackends("delete_ride_plan", { plan_id: plan }));
  });

  it("get_day_templates names a day's deleted plan \"(deleted plan)\"", async () => {
    reply(await bothBackends("create_ride_plan", { name: "Zone 4 intervals", definition: ZONE_4 }));
    const plan = NEW_IDS[0];
    reply(await bothBackends("delete_ride_plan", { plan_id: plan }));
    // A day left pointing at the deleted plan (set before the delete guard existed).
    local().workout_days!.find((d) => d.id === D2)!.ride_plan_id = plan;
    sb.tables.workout_days!.find((d) => d.id === D2)!.ride_plan_id = plan;
    rpcWithRideDay(plan);
    expect(ridePlanColumns(reply(await bothBackends("get_day_templates")))[2]).toEqual([D2, plan, "(deleted plan)"]);
  });

  // AI-904: a ride-only session in get_workout_history carries its live plan's name.
  it("get_workout_history names a ride-only session's live plan, the same on both", async () => {
    reply(await bothBackends("create_ride_plan", { name: "Zone 4 intervals", definition: ZONE_4 }));
    const plan = NEW_IDS[0];
    const S6 = "50000000-0000-4000-8000-000000000006";
    const session = { id: S6, workout_day_id: D2, performed_on: "2026-08-25", created_at: TS("08-25"), ride_plan_id: plan, ride_plan_version: 1 };
    sb.tables.sessions!.push({ ...session, completed_at: "2026-08-25T18:30:00+00:00" });
    local().sessions!.push({ ...session, completed_at: "2026-08-25T18:30:00.000Z" });
    // What Postgres returns: S6 has no sets, so one row with null set columns, after S5.
    const pgRows = structuredClone(RPC_RESULTS.get_workout_history) as AnyRow[];
    pgRows.splice(3, 0, {
      session_id: S6, performed_on: "2026-08-25", workout_day_id: D2, workout_day_name: "Pull",
      exercise_id: null, exercise_name: null, set_number: null, weight: null, reps: null,
    });
    vi.spyOn(sb.client, "rpc").mockImplementation(async (name: string) => ({
      data: name === "get_workout_history" ? structuredClone(pgRows) : structuredClone(RPC_RESULTS[name]),
      error: null,
    }));
    const history = reply(await bothBackends("get_workout_history", { start_date: "2026-08-24", end_date: "2026-08-26" }));
    expect(history[3]).toEqual({
      session_id: S6, performed_on: "2026-08-25", workout_day_id: D2, workout_day_name: "Pull",
      ride_plan_id: plan, ride_plan_name: "Zone 4 intervals", ride_plan_version: 1, completed_at: "2026-08-25T18:30:00+00:00",
    });
    expect(history).toHaveLength(5);
  });

  it("set_day_ride_plan errors: malformed ids, a missing or deleted day, a missing or deleted plan", async () => {
    reply(await bothBackends("create_ride_plan", { name: "Zone 4 intervals", definition: ZONE_4 }));
    const plan = NEW_IDS[0];
    expect(text(await bothBackends("set_day_ride_plan", { day_id: "Pull", ride_plan_id: plan }))).toBe(
      'set_day_ride_plan failed: expected a UUID for day_id, got "Pull".',
    );
    expect(text(await bothBackends("set_day_ride_plan", { day_id: D2, ride_plan_id: "Zone 4 intervals" }))).toBe(
      'set_day_ride_plan failed: expected a UUID for ride_plan_id, got "Zone 4 intervals".',
    );
    expect(text(await bothBackends("set_day_ride_plan", { day_id: MISSING, ride_plan_id: plan }))).toBe(
      `set_day_ride_plan failed: Day template ${MISSING} not found.`,
    );
    expect(text(await bothBackends("set_day_ride_plan", { day_id: D3, ride_plan_id: null }))).toBe(
      `set_day_ride_plan failed: Day template ${D3} not found.`,
    );
    expect(text(await bothBackends("set_day_ride_plan", { day_id: D2, ride_plan_id: MISSING }))).toBe(
      `set_day_ride_plan failed: Ride plan ${MISSING} not found`,
    );
    reply(await bothBackends("delete_ride_plan", { plan_id: plan }));
    const deleted = await bothBackends("set_day_ride_plan", { day_id: D2, ride_plan_id: plan });
    expect(text(deleted)).toBe(`set_day_ride_plan failed: Ride plan ${plan} not found`);
    expect(deleted.isError).toBe(true);
    expect(local().workout_days!.find((d) => d.id === D2)!.ride_plan_id ?? null).toBeNull();
  });
});

describe("exercise tools", () => {
  it("list_exercises: live exercises in en_US name order, same as Supabase", async () => {
    const r = await parity("list_exercises");
    expect((JSON.parse(text(r)) as { name: string }[]).map((e) => e.name)).toEqual([
      "Arnold Press",
      "bench press",
      "Good Morning",
      "Lateral Raise",
      "Squat",
    ]);
  });

  it("create_exercise: same text as Supabase, and the row is written", async () => {
    fixIds();
    const r = await parity("create_exercise", { name: "Face Pull", cue: "High elbows", default_sets: 4 });
    expect(text(r)).toBe(
      json({ id: NEW_IDS[0], name: "Face Pull", cue: "High elbows", defaultSets: 4, defaultRepLow: 10, defaultRepHigh: 12 }),
    );
    expect(local().exercises!.find((e) => e.id === NEW_IDS[0])).toMatchObject({ name: "Face Pull", archived_at: null });
  });

  it("create_exercise validation", async () => {
    const r = await parity("create_exercise", { name: "X", default_rep_low: 0 });
    expect(text(r)).toBe("create_exercise failed: default_rep_low must be an integer between 1 and 40.");
  });

  it("update_exercise", async () => {
    const r = await parity("update_exercise", { id: E2, cue: "Rotate", default_rep_high: 15 });
    expect(text(r)).toBe(
      json({ id: E2, name: "Arnold Press", cue: "Rotate", defaultSets: 3, defaultRepLow: 10, defaultRepHigh: 15 }),
    );
  });

  it("update_exercise errors", async () => {
    expect(text(await parity("update_exercise", { id: E2 }))).toBe(
      "update_exercise failed: must provide at least one field to update.",
    );
    expect(text(await parity("update_exercise", { id: MISSING, name: "x" }))).toBe(
      `update_exercise failed: Exercise ${MISSING} not found.`,
    );
    expect(text(await parity("update_exercise", { id: E2, default_rep_low: 13 }))).toBe(
      "update_exercise failed: default_rep_low (13) must be less than or equal to default_rep_high (12).",
    );
    expect(text(await parity("update_exercise", { id: "bench", name: "x" }))).toBe(
      'update_exercise failed: expected a UUID for id, got "bench".',
    );
  });

  it("delete_exercise refuses an exercise attached to a day, in Supabase's words", async () => {
    const r = await parity("delete_exercise", { exercise_id: E1 });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe(
      `delete_exercise failed: Exercise ${E1} is attached to one or more days; use remove_exercise_from_day to detach it first.`,
    );
    expect(local().exercises!.find((e) => e.id === E1)!.archived_at).toBeNull();
  });

  it("delete_exercise refuses an exercise with scheme history", async () => {
    const r = await parity("delete_exercise", { exercise_id: E6 });
    expect(text(r)).toBe(`delete_exercise failed: Exercise ${E6} has logged sets or scheme history and cannot be deleted.`);
  });

  it("delete_exercise soft-deletes an unused exercise", async () => {
    const r = await parity("delete_exercise", { exercise_id: E5 });
    expect(text(r)).toBe(json({ id: E5, name: "Lateral Raise", deleted: true }));
    expect(local().exercises!.find((e) => e.id === E5)!.archived_at).toEqual(expect.any(String));
  });

  it("delete_exercise on an already deleted exercise is not found", async () => {
    const r = await parity("delete_exercise", { exercise_id: E4 });
    expect(text(r)).toBe(`delete_exercise failed: Exercise ${E4} not found.`);
  });
});

// ---- days --------------------------------------------------------------------------

describe("day template tools", () => {
  it("create_day_template, in a program", async () => {
    fixIds();
    const r = await parity("create_day_template", { name: "Legs", program_id: P1 });
    expect(text(r)).toBe(json({ id: NEW_IDS[0], name: "Legs", position: 0, exerciseIds: [], programId: P1 }));
    expect(local().workout_days!.find((d) => d.id === NEW_IDS[0])).toMatchObject({ program_id: P1, program_position: 2 });
  });

  it("create_day_template with a missing program", async () => {
    const r = await parity("create_day_template", { name: "Legs", program_id: MISSING });
    expect(text(r)).toBe(`create_day_template failed: Program ${MISSING} not found.`);
  });

  it("rename_day_template", async () => {
    const r = await parity("rename_day_template", { day_id: D2, name: "Back" });
    expect(text(r)).toBe(json({ id: D2, name: "Back", position: 1 }));
    expect(local().workout_days!.find((d) => d.id === D2)!.name).toBe("Back");
  });

  it("rename_day_template on a deleted day is not found", async () => {
    const r = await parity("rename_day_template", { day_id: D3, name: "x" });
    expect(text(r)).toBe(`rename_day_template failed: Day template ${D3} not found.`);
  });

  it("delete_day_template", async () => {
    const r = await parity("delete_day_template", { day_id: D2 });
    expect(text(r)).toBe(json({ id: D2, name: "Pull", deleted: true }));
    expect(local().workout_days!.find((d) => d.id === D2)!.archived_at).toEqual(expect.any(String));
  });

  it("add_exercise_to_day appends at the next position", async () => {
    fixIds();
    const r = await parity("add_exercise_to_day", { day_id: D2, exercise_id: E5 });
    expect(text(r)).toBe(json({ day_id: D2, exercise_id: E5 }));
    expect(local().workout_day_exercises!.find((l) => l.workout_day_id === D2 && l.exercise_id === E5)).toMatchObject({
      position: 1,
    });
  });

  it("add_exercise_to_day refuses a duplicate", async () => {
    const r = await parity("add_exercise_to_day", { day_id: D1, exercise_id: E1 });
    expect(text(r)).toBe(`add_exercise_to_day failed: Exercise ${E1} is already on day ${D1}.`);
  });

  it("add_exercise_to_day: missing day, deleted exercise, malformed id", async () => {
    expect(text(await parity("add_exercise_to_day", { day_id: MISSING, exercise_id: E1 }))).toBe(
      `add_exercise_to_day failed: Day template ${MISSING} not found.`,
    );
    expect(text(await parity("add_exercise_to_day", { day_id: D2, exercise_id: E4 }))).toBe(
      `add_exercise_to_day failed: Exercise ${E4} not found.`,
    );
    expect(text(await parity("add_exercise_to_day", { day_id: "Push", exercise_id: E1 }))).toBe(
      'add_exercise_to_day failed: expected a UUID for day_id, got "Push".',
    );
  });

  it("remove_exercise_from_day", async () => {
    const r = await parity("remove_exercise_from_day", { day_id: D1, exercise_id: E2 });
    expect(text(r)).toBe(json({ day_id: D1, exercise_id: E2, removed: true }));
    expect(local().workout_day_exercises!.some((l) => l.workout_day_id === D1 && l.exercise_id === E2)).toBe(false);
  });

  it("reorder_day_exercises keeps each exercise's scheme", async () => {
    fixIds();
    const r = await parity("reorder_day_exercises", { day_id: D1, exercise_ids: [E2, E1] });
    expect(text(r)).toBe(json({ day_id: D1, exercise_ids: [E2, E1] }));
    const links = local().workout_day_exercises!.filter((l) => l.workout_day_id === D1);
    expect(links.map((l) => [l.exercise_id, l.position, l.target_sets])).toEqual(
      expect.arrayContaining([
        [E2, 0, null],
        [E1, 1, JSON.stringify(SCHEME)],
      ]),
    );
    expect(links).toHaveLength(2);
  });

  it("reorder_day_exercises refuses a membership change", async () => {
    const r = await parity("reorder_day_exercises", { day_id: D1, exercise_ids: [E1, E5] });
    expect(text(r)).toBe(
      `reorder_day_exercises failed: exercise_ids missing [${E2}] and unexpected [${E5}]. Use add_exercise_to_day/remove_exercise_from_day to change membership instead.`,
    );
    expect(text(await parity("reorder_day_exercises", { day_id: D1, exercise_ids: [E1, E1] }))).toBe(
      "reorder_day_exercises failed: exercise_ids contains duplicate ids.",
    );
  });

  it("set_day_exercise_scheme writes the scheme and a history row", async () => {
    fixIds();
    const sets = [
      { weight: 60, reps: 8 },
      { weight: 62.5, reps: 6 },
    ];
    const r = await parity("set_day_exercise_scheme", { day_id: D2, exercise_id: E3, sets });
    expect(text(r)).toBe(
      json({
        day_id: D2,
        exercise_id: E3,
        sets: [
          { setNumber: 1, weight: 60, reps: 8 },
          { setNumber: 2, weight: 62.5, reps: 6 },
        ],
      }),
    );
    expect(local().workout_day_exercises!.find((l) => l.workout_day_id === D2)!.target_sets).toBe(JSON.stringify(sets));
    expect(local().workout_day_exercise_scheme_history!.find((h) => h.id === NEW_IDS[0])).toMatchObject({
      workout_day_id: D2,
      exercise_id: E3,
      target_sets: JSON.stringify(sets),
    });
  });

  it("set_day_exercise_scheme errors", async () => {
    expect(text(await parity("set_day_exercise_scheme", { day_id: D2, exercise_id: E1, sets: null }))).toBe(
      `set_day_exercise_scheme failed: Exercise ${E1} is not on day ${D2}.`,
    );
    expect(text(await parity("set_day_exercise_scheme", { day_id: D2, exercise_id: E3, sets: [{ weight: 600, reps: 5 }] }))).toBe(
      "set_day_exercise_scheme failed: set 1 weight must be between 0 and 500.",
    );
  });
});

// ---- programs ------------------------------------------------------------------

describe("program tools", () => {
  it("create_program", async () => {
    fixIds();
    const r = await parity("create_program", { name: "PPL" });
    expect(text(r)).toBe(json({ id: NEW_IDS[0], name: "PPL" }));
  });

  it("rename_program", async () => {
    const r = await parity("rename_program", { program_id: P1, name: "UL" });
    expect(text(r)).toBe(json({ id: P1, name: "UL" }));
    expect(text(await parity("rename_program", { program_id: "nope", name: "UL" }))).toBe(
      'rename_program failed: Program nope not found.',
    );
  });

  it("delete_program", async () => {
    const r = await parity("delete_program", { program_id: P1 });
    expect(text(r)).toBe(json({ id: P1, name: "Upper/Lower", deleted: true }));
    expect(local().programs![0]!.archived_at).toEqual(expect.any(String));
  });

  it("add_day_to_program refuses a day already in a program", async () => {
    const r = await parity("add_day_to_program", { day_id: D1, program_id: P1 });
    expect(text(r)).toBe(`add_day_to_program failed: Day ${D1} is already in program ${P1}; remove it first.`);
  });

  it("remove_day_from_program, then add_day_to_program appends it", async () => {
    const removed = await parity("remove_day_from_program", { day_id: D1 });
    expect(text(removed)).toBe(json({ day_id: D1, removed: true }));
    expect(local().workout_days!.find((d) => d.id === D1)).toMatchObject({ program_id: null, program_position: null });

    const added = await callStarkeep("add_day_to_program", { day_id: D1, program_id: P1 });
    expect(text(added)).toBe(json({ day_id: D1, program_id: P1 }));
    expect(local().workout_days!.find((d) => d.id === D1)).toMatchObject({ program_id: P1, program_position: 2 });
  });

  it("add_day_to_program / remove_day_from_program with a malformed day id fail with Postgres's uuid error", async () => {
    expect(text(await parity("add_day_to_program", { day_id: "Push", program_id: P1 }))).toBe(
      'add_day_to_program failed: invalid input syntax for type uuid: "Push"',
    );
    expect(text(await parity("remove_day_from_program", { day_id: "Push" }))).toBe(
      'remove_day_from_program failed: invalid input syntax for type uuid: "Push"',
    );
  });

  it("reorder_program_days", async () => {
    const r = await parity("reorder_program_days", { program_id: P1, day_ids: [D2, D1] });
    expect(text(r)).toBe(json({ program_id: P1, day_ids: [D2, D1] }));
    expect(local().workout_days!.filter((d) => d.program_id === P1).map((d) => [d.id, d.program_position])).toEqual([
      [D1, 1],
      [D2, 0],
    ]);
  });

  it("reorder_program_days refuses a membership change", async () => {
    const r = await parity("reorder_program_days", { program_id: P1, day_ids: [D1] });
    expect(text(r)).toBe(
      `reorder_program_days failed: day_ids missing [${D2}]. Use add_day_to_program/remove_day_from_program to change membership instead.`,
    );
  });
});

// ---- every tool -----------------------------------------------------------------

describe("auth context", () => {
  it("no context means every tool answers unauthenticated", async () => {
    const { handleMcpRequest } = await import("./mcp.js");
    const res = await handleMcpRequest(
      new Request("http://local/mcp", { method: "POST", headers: mcpHeaders(), body: toolCall("list_exercises") }),
      {},
    );
    const body = (await res.json()) as { result: ToolReply };
    expect(body.result).toEqual({ isError: true, content: [{ type: "text", text: "unauthenticated" }] });
    expect(dataRequests).toHaveLength(0);
  });

  it("local mode sends no delegation token", async () => {
    await callStarkeep("list_exercises");
    expect(dataRequests.length).toBeGreaterThan(0);
    for (const r of dataRequests) expect(r.delegation).toBeNull();
  });

  it("local mode refuses a request a page on another site sent", async () => {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: { ...mcpHeaders(), "sec-fetch-site": "cross-site" },
      body: toolCall("list_exercises"),
    });
    expect(res.status).toBe(401);
    expect(dataRequests).toHaveLength(0);
  });
});

// ---- cloud: delegation tokens ------------------------------------------------

describe("cloud mode", () => {
  beforeEach(() => {
    process.env.STARKEEP_APP_CLIENT_MODE = "cloud";
  });

  /** A `readwrite` delegation for `userId`, whose own store holds one exercise. */
  function userWith(userId: string, exerciseName: string) {
    const token = `skd_${userId}`;
    delegations.set(token, { userId, mode: "readwrite" });
    const s = store(userId);
    s.tables.exercises = [
      { id: crypto.randomUUID(), name: exerciseName, cue: "", default_sets: 3, default_rep_low: 8, default_rep_high: 10, created_at: TS("08-01"), archived_at: null },
    ];
    return { token, store: s };
  }

  it("no bearer is a 401 challenge without invalid_token, and reads nothing", async () => {
    const res = await app.request("/mcp", { method: "POST", headers: mcpHeaders(), body: toolCall("list_exercises") });
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).not.toContain("invalid_token");
    expect(dataRequests).toHaveLength(0);
  });

  it("a bearer that is not a valid delegation is a 401 with invalid_token, and reads nothing", async () => {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders("exr_an-old-exercise-token"),
      body: toolCall("list_exercises"),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(dataRequests).toHaveLength(0);
  });

  it("every row request during a tool call carries the request's delegation token", async () => {
    const a = userWith("user-a", "A Press");
    a.store.tables.workout_days = [
      { id: D1, name: "Push", position: 0, program_id: null, program_position: null, created_at: TS("08-01"), archived_at: null },
    ];
    const exerciseId = a.store.tables.exercises![0]!.id as string;
    const r = await callStarkeep("add_exercise_to_day", { day_id: D1, exercise_id: exerciseId }, a.token);
    expect(text(r)).toBe(json({ day_id: D1, exercise_id: exerciseId }));
    // findDay, findExercise, duplicate check, last position, insert.
    expect(dataRequests.length).toBeGreaterThanOrEqual(5);
    for (const req of dataRequests) expect(req.delegation).toBe(a.token);
    expect(a.store.tables.workout_day_exercises).toHaveLength(1);
  });

  it("two concurrent requests for different users never share a transport", async () => {
    const a = userWith("user-a", "A Press");
    const b = userWith("user-b", "B Row");

    const [ra, rb] = await Promise.all([
      callStarkeep("list_exercises", undefined, a.token),
      callStarkeep("list_exercises", undefined, b.token),
    ]);
    expect((JSON.parse(text(ra)) as { name: string }[]).map((e) => e.name)).toEqual(["A Press"]);
    expect((JSON.parse(text(rb)) as { name: string }[]).map((e) => e.name)).toEqual(["B Row"]);

    // One transport per request, distinct objects, each bound to its own
    // request's delegation token.
    expect(created.transports).toHaveLength(2);
    expect(new Set(created.transports.map((t) => t.transport)).size).toBe(2);
    expect(created.transports.map((t) => t.delegation).sort()).toEqual([a.token, b.token].sort());

    const appReads = dataRequests.filter((r) => r.path.startsWith("/app-data/db/exercises"));
    expect(appReads).toHaveLength(2);
    expect(appReads.map((r) => r.delegation).sort()).toEqual([a.token, b.token].sort());
  });
});

// Runs last (vitest runs a file's tests in order): every tool was exercised.
describe("coverage", () => {
  it("every one of the 43 tools in tools/list was called through the Starkeep app above", async () => {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const names = ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toHaveLength(43);
    expect(names.filter((n) => !called.has(n))).toEqual([]);
  });
});
