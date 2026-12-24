// @vitest-environment node
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sha256Hex } from "./mcp-login.js";
import { createRideToolHandlers, RIDE_TOOL_NAMES } from "../src/analysis/rides/index.js";
import { buildUuidRideFixtures, FIXTURE_NOW, fixtureReads } from "../src/analysis/rides/testFixtures.js";
import type { RideFixtures } from "../src/rides/testing/fixtures.js";
import { DEFAULT_ATHLETE_TIMEZONE } from "../src/metrics/dates.js";

// Fake mcp_sessions store + GoTrue refresh + per-user RPC fixtures, keyed the same way
// the real Supabase tables are: a session row maps a hashed bearer token to a
// refresh_token, refreshing a refresh_token rotates it (old one dead, per Supabase's
// rotation behavior), and RPC results are scoped to whichever user the caller's
// current access_token belongs to.
type SessionRow = { id: string; user_id: string; refresh_token: string };

const sessionsById = new Map<string, SessionRow>();
const tokenHashToId = new Map<string, string>();
const validRefreshTokens = new Map<string, string>();
const accessTokenOwner = new Map<string, string>();
const rpcCalls: Array<{ name: string; args?: Record<string, unknown> }> = [];
let seq = 0;

interface FakeRow {
  id: string;
  user_id: string;
  [key: string]: unknown;
}

// The ride tables (AI-654) are read-only here: the ride tools only select.
const RIDE_TABLES = [
  "external_activities",
  "activity_streams",
  "body_weights",
  "athlete_settings",
  "ftp_history",
  "daily_training_load",
  "sync_state",
] as const;

type FakeTableName =
  | "workout_days"
  | "exercises"
  | "workout_day_exercises"
  | "workout_day_exercise_scheme_history"
  | "programs"
  | "session_sets"
  | "sessions"
  | "ride_plan_heads"
  | (typeof RIDE_TABLES)[number];

const TABLES: Record<FakeTableName, FakeRow[]> = {
  workout_days: [],
  exercises: [],
  workout_day_exercises: [],
  workout_day_exercise_scheme_history: [],
  programs: [],
  session_sets: [],
  // AI-899: get_workout_history reads ride sessions' columns; get_day_templates reads plan names.
  sessions: [],
  ride_plan_heads: [],
  external_activities: [],
  activity_streams: [],
  body_weights: [],
  athlete_settings: [],
  ftp_history: [],
  daily_training_load: [],
  sync_state: [],
};
/** Which access token each table read was made with (per-user scoping of the ride tools). */
const tableReads: Array<{ table: string; accessToken: string }> = [];
/** Every `range(from, to)` a select asked for, by table (how much a paged read fetched). */
const rangeRequests: Array<{ table: string; from: number; to: number }> = [];
let fakeRowSeq = 0;
function nextFakeId(prefix: string): string {
  return `${prefix}-${++fakeRowSeq}`;
}
let forcedError: { table: FakeTableName; op: "select" | "insert" | "update" | "delete"; message: string } | null = null;

type FakeResult = { data: unknown; error: { message: string } | null };
type FakeMode = "list" | "single" | "maybeSingle";

// Emulates just enough of Postgres RLS for the write tools under test: every row is
// owned by whichever user's access token built the client, select/update/delete only
// ever see rows owned by that caller (own_select/own_update/own_delete), and inserting
// into workout_day_exercises additionally requires the referenced day and exercise to
// both already belong to that same caller (0003_harden_child_rls.sql).
class FakeQuery implements PromiseLike<FakeResult> {
  private filters: Array<[string, unknown]> = [];
  private notNull: string[] = [];
  private bounds: Array<[string, "gte" | "lte", string | number]> = [];
  private orders: Array<{ col: string; asc: boolean }> = [];
  private limitN?: number;
  private rangeFrom?: number;
  private rangeTo?: number;
  private mode: FakeMode = "list";

  constructor(
    private tableName: FakeTableName,
    private table: FakeRow[],
    private callerId: string,
    private op: "select" | "insert" | "update" | "delete",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private payload?: any,
  ) {}

  select(): this {
    return this;
  }
  eq(col: string, val: unknown): this {
    this.filters.push([col, val]);
    return this;
  }
  is(col: string, val: unknown): this {
    this.filters.push([col, val]);
    return this;
  }
  // Only `.not(col, "is", null)` is used.
  not(col: string, op: string, val: unknown): this {
    if (op !== "is" || val !== null) throw new Error(`FakeQuery.not(${col}, ${op}, ${String(val)}) is not supported`);
    this.notNull.push(col);
    return this;
  }
  gte(col: string, val: string | number): this {
    this.bounds.push([col, "gte", val]);
    return this;
  }
  lte(col: string, val: string | number): this {
    this.bounds.push([col, "lte", val]);
    return this;
  }
  // Successive calls add sort keys, as PostgREST does (first call is the primary key).
  order(col: string, opts?: { ascending?: boolean }): this {
    this.orders.push({ col, asc: opts?.ascending ?? true });
    return this;
  }
  limit(n: number): this {
    this.limitN = n;
    return this;
  }
  // Inclusive bounds; slices the matched rows, so readPages' paging ends on an empty page.
  range(from: number, to: number): this {
    rangeRequests.push({ table: this.tableName, from, to });
    this.rangeFrom = from;
    this.rangeTo = to;
    return this;
  }
  single(): this {
    this.mode = "single";
    return this;
  }
  maybeSingle(): this {
    this.mode = "maybeSingle";
    return this;
  }

  private owned(): FakeRow[] {
    return this.table.filter((r) => r.user_id === this.callerId);
  }

  private matched(rows: FakeRow[]): FakeRow[] {
    let out = rows.filter(
      (r) =>
        this.filters.every(([col, val]) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val)) &&
        this.notNull.every((col) => r[col] !== null && r[col] !== undefined) &&
        // Timestamps here are all UTC ISO strings of one shape, so they compare as text.
        this.bounds.every(([col, op, val]) => {
          const v = r[col] as string | number;
          return op === "gte" ? v >= val : v <= val;
        }),
    );
    if (this.orders.length) {
      out = out.slice().sort((a, b) => {
        for (const { col, asc } of this.orders) {
          const x = a[col] as string | number;
          const y = b[col] as string | number;
          const c = typeof x === "number" && typeof y === "number" ? x - y : x < y ? -1 : x > y ? 1 : 0;
          if (c !== 0) return asc ? c : -c;
        }
        return 0;
      });
    }
    if (this.rangeFrom !== undefined) out = out.slice(this.rangeFrom, this.rangeTo! + 1);
    if (this.limitN !== undefined) out = out.slice(0, this.limitN);
    return out;
  }

  private finish(rows: FakeRow[]): FakeResult {
    if (this.mode === "single") {
      return rows.length ? { data: rows[0], error: null } : { data: null, error: { message: "no rows found" } };
    }
    if (this.mode === "maybeSingle") {
      return { data: rows[0] ?? null, error: null };
    }
    return { data: rows, error: null };
  }

  private run(): FakeResult {
    if (forcedError && forcedError.table === this.tableName && forcedError.op === this.op) {
      const err = forcedError;
      forcedError = null;
      return { data: null, error: { message: err.message } };
    }

    if (this.op === "select") return this.finish(this.matched(this.owned()));

    if (this.op === "delete") {
      for (const row of this.matched(this.owned())) {
        const idx = this.table.indexOf(row);
        if (idx !== -1) this.table.splice(idx, 1);
      }
      return { data: null, error: null };
    }

    if (this.op === "update") {
      const targets = this.matched(this.owned());
      for (const row of targets) Object.assign(row, this.payload);
      return this.finish(targets);
    }

    const inputs: Array<Record<string, unknown>> = Array.isArray(this.payload) ? this.payload : [this.payload];
    const inserted: FakeRow[] = [];
    for (const input of inputs) {
      if (this.tableName === "workout_day_exercises") {
        const dayOwned = TABLES.workout_days.some((d) => d.id === input.workout_day_id && d.user_id === this.callerId);
        const exOwned = TABLES.exercises.some((e) => e.id === input.exercise_id && e.user_id === this.callerId);
        if (!dayOwned || !exOwned) {
          return { data: null, error: { message: "new row violates row-level security policy" } };
        }
      }
      // position defaults to 0, mirroring workout_days.position/workout_day_exercises.position's
      // `not null default 0` column default — overridable when the caller supplies it explicitly
      // (e.g. addExerciseToDay, updateDayExercises).
      const row: FakeRow = { id: nextFakeId(this.tableName), user_id: this.callerId, position: 0, ...input };
      this.table.push(row);
      inserted.push(row);
    }
    return this.finish(inserted);
  }

  then<TResult1 = FakeResult, TResult2 = never>(
    onfulfilled?: ((value: FakeResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(this.run()).then(onfulfilled, onrejected);
  }
}

function fakeFrom(tableName: FakeTableName, callerId: string | undefined) {
  const table = TABLES[tableName];
  if (!callerId) {
    const errResult: FakeResult = { data: null, error: { message: "invalid access token" } };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stub: any = {
      select: () => stub,
      insert: () => stub,
      update: () => stub,
      delete: () => stub,
      eq: () => stub,
      is: () => stub,
      not: () => stub,
      gte: () => stub,
      lte: () => stub,
      order: () => stub,
      limit: () => stub,
      range: () => stub,
      single: () => stub,
      maybeSingle: () => stub,
      then: (res: (v: FakeResult) => unknown) => Promise.resolve(errResult).then(res),
    };
    return stub;
  }
  return {
    select: () => new FakeQuery(tableName, table, callerId, "select"),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    insert: (payload: any) => new FakeQuery(tableName, table, callerId, "insert", payload),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    update: (payload: any) => new FakeQuery(tableName, table, callerId, "update", payload),
    delete: () => new FakeQuery(tableName, table, callerId, "delete"),
  };
}

function seedDay(userId: string, id: string, name: string, position = 0, deletedAt: string | null = null): FakeRow {
  const row: FakeRow = { id, user_id: userId, name, position, deleted_at: deletedAt };
  TABLES.workout_days.push(row);
  return row;
}

function seedExercise(userId: string, id: string, name: string, deletedAt: string | null = null): FakeRow {
  const row: FakeRow = {
    id,
    user_id: userId,
    name,
    cue: "",
    default_sets: 3,
    default_rep_low: 10,
    default_rep_high: 12,
    deleted_at: deletedAt,
  };
  TABLES.exercises.push(row);
  return row;
}

function seedProgram(userId: string, id: string, name: string, deletedAt: string | null = null): FakeRow {
  const row: FakeRow = { id, user_id: userId, name, deleted_at: deletedAt };
  TABLES.programs.push(row);
  return row;
}

function seedSessionSet(userId: string, exerciseId: string): FakeRow {
  const row: FakeRow = {
    id: nextFakeId("session_sets"),
    user_id: userId,
    session_id: nextFakeId("session"),
    exercise_id: exerciseId,
    set_number: 1,
    weight: 100,
    reps: 5,
  };
  TABLES.session_sets.push(row);
  return row;
}

function seedDayExercise(userId: string, dayId: string, exerciseId: string, position: number, targetSets: unknown = null): FakeRow {
  const row: FakeRow = {
    id: nextFakeId("wde"),
    user_id: userId,
    workout_day_id: dayId,
    exercise_id: exerciseId,
    position,
    target_sets: targetSets,
  };
  TABLES.workout_day_exercises.push(row);
  return row;
}

const FIXTURES: Record<
  string,
  {
    progression_for_exercise: unknown;
    sets_for_exercise: unknown;
    weekly_volume: unknown;
    training_gaps: unknown;
    get_day_templates: unknown;
    get_workout_history: unknown;
    scheme_history_for_day_exercise: unknown;
    adherence_for_day: unknown;
  }
> = {
  "user-a": {
    progression_for_exercise: [{ performed_on: "2026-08-01", sets: 3, top_weight: 100, volume: 3000 }],
    sets_for_exercise: [{ performed_on: "2026-08-01", set_number: 1, weight: 95, reps: 5 }],
    weekly_volume: [{ week: "2026-08-24", sessions: 2, total_volume: 8000 }],
    training_gaps: [{ performed_on: "2026-08-24", days_since_prev: null }],
    get_day_templates: [{ workout_day_id: "11111111-1111-4111-8111-111111111111", workout_day_name: "Push", exercise_name: "Bench" }],
    get_workout_history: [{ session_id: "sess-a", performed_on: "2026-08-24", exercise_name: "Bench" }],
    scheme_history_for_day_exercise: [{ target_sets: [{ weight: 225, reps: 5 }], recorded_at: "2026-08-01T00:00:00Z" }],
    adherence_for_day: [
      { session_id: "sess-a", performed_on: "2026-08-24", exercise_name: "Bench", sets_status: "match", reps_status: "match", weight_status: "under" },
    ],
  },
  "user-b": {
    progression_for_exercise: [{ performed_on: "2026-08-02", sets: 5, top_weight: 200, volume: 6000 }],
    sets_for_exercise: [{ performed_on: "2026-08-02", set_number: 1, weight: 185, reps: 5 }],
    weekly_volume: [{ week: "2026-08-24", sessions: 1, total_volume: 4000 }],
    training_gaps: [{ performed_on: "2026-08-26", days_since_prev: null }],
    get_day_templates: [{ workout_day_id: "22222222-2222-4222-8222-222222222222", workout_day_name: "Pull", exercise_name: "Row" }],
    get_workout_history: [{ session_id: "sess-b", performed_on: "2026-08-26", exercise_name: "Row" }],
    scheme_history_for_day_exercise: [{ target_sets: [{ weight: 185, reps: 5 }], recorded_at: "2026-08-02T00:00:00Z" }],
    adherence_for_day: [
      { session_id: "sess-b", performed_on: "2026-08-26", exercise_name: "Row", sets_status: "over", reps_status: "match", weight_status: "match" },
    ],
  },
};

/** get_day_templates rows as the tool prints them for days with no ride plan (AI-899). */
function noRide(rows: unknown): unknown {
  return (rows as Record<string, unknown>[]).map((r) => ({ ...r, ride_plan_id: null, ride_plan_name: null }));
}

function seedSession(userId: string, bearerToken: string): void {
  const id = `row-${userId}`;
  const refreshToken = `refresh-${userId}-0`;
  sessionsById.set(id, { id, user_id: userId, refresh_token: refreshToken });
  tokenHashToId.set(sha256Hex(bearerToken), id);
  validRefreshTokens.set(refreshToken, userId);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeSupabaseClient(_url: string, _key: string, options?: any) {
  const authHeader: string | undefined = options?.global?.headers?.Authorization;

  if (authHeader) {
    const accessToken = authHeader.replace(/^Bearer /, "");
    return {
      rpc: async (name: string, args?: Record<string, unknown>) => {
        rpcCalls.push({ name, args });
        const userId = accessTokenOwner.get(accessToken);
        if (!userId) return { data: null, error: { message: "invalid access token" } };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return { data: (FIXTURES[userId] as any)[name], error: null };
      },
      from: (tableName: FakeTableName) => {
        tableReads.push({ table: tableName, accessToken });
        return fakeFrom(tableName, accessTokenOwner.get(accessToken));
      },
    };
  }

  return {
    from: () => ({
      select: () => ({
        eq: (_col: string, hash: string) => ({
          maybeSingle: async () => {
            const id = tokenHashToId.get(hash);
            if (!id) return { data: null, error: null };
            const row = sessionsById.get(id)!;
            return { data: { id: row.id, user_id: row.user_id, refresh_token: row.refresh_token }, error: null };
          },
        }),
      }),
      update: (patch: { refresh_token: string }) => ({
        eq: async (_col: string, id: string) => {
          const row = sessionsById.get(id);
          if (row) row.refresh_token = patch.refresh_token;
          return { error: null };
        },
      }),
    }),
    auth: {
      refreshSession: async ({ refresh_token }: { refresh_token: string }) => {
        const userId = validRefreshTokens.get(refresh_token);
        if (!userId) return { data: { session: null }, error: { message: "invalid grant" } };
        validRefreshTokens.delete(refresh_token);
        seq += 1;
        const accessToken = `access-${userId}-${seq}`;
        const rotatedRefreshToken = `refresh-${userId}-${seq}`;
        validRefreshTokens.set(rotatedRefreshToken, userId);
        accessTokenOwner.set(accessToken, userId);
        return { data: { session: { access_token: accessToken, refresh_token: rotatedRefreshToken } }, error: null };
      },
    },
  };
}

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn((...args: unknown[]) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    makeSupabaseClient(...(args as [string, string, any?])),
  ),
}));

vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");

const { default: handler } = await import("./mcp");

function withJsonBody(req: import("node:http").IncomingMessage): Promise<import("node:http").IncomingMessage & { body?: unknown }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const reqWithBody = req as import("node:http").IncomingMessage & { body?: unknown };
      if (raw.length > 0) {
        try {
          reqWithBody.body = JSON.parse(raw);
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }
      resolve(reqWithBody);
    });
    req.on("error", reject);
  });
}

describe("api/mcp handler", () => {
  let server: Server;
  let baseUrl: URL;

  beforeEach(async () => {
    sessionsById.clear();
    tokenHashToId.clear();
    validRefreshTokens.clear();
    accessTokenOwner.clear();
    rpcCalls.length = 0;
    seq = 0;
    TABLES.workout_days.length = 0;
    TABLES.exercises.length = 0;
    TABLES.workout_day_exercises.length = 0;
    TABLES.programs.length = 0;
    TABLES.workout_day_exercise_scheme_history.length = 0;
    TABLES.session_sets.length = 0;
    TABLES.sessions.length = 0;
    TABLES.ride_plan_heads.length = 0;
    for (const t of RIDE_TABLES) TABLES[t].length = 0;
    tableReads.length = 0;
    rangeRequests.length = 0;
    fakeRowSeq = 0;
    forcedError = null;
    seedSession("user-a", "token-a");
    seedSession("user-b", "token-b");

    server = createServer((req, res) => {
      withJsonBody(req)
        .then((reqWithBody) => handler(reqWithBody, res))
        .catch((err) => {
          res.statusCode = 500;
          res.end(String(err));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = new URL(`http://127.0.0.1:${port}/api/mcp`);
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function connectAs(bearerToken: string): Promise<Client> {
    const client = new Client({ name: "test-client", version: "0.0.1" });
    const transport = new StreamableHTTPClientTransport(baseUrl, {
      requestInit: { headers: { Authorization: `Bearer ${bearerToken}` } },
    });
    await client.connect(transport);
    return client;
  }

  it("lists the progression, sets, weekly-volume, training-gaps, day-templates, and workout-history tools", async () => {
    const client = await connectAs("token-a");

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "activity_stats",
      "add_day_to_program",
      "add_exercise_to_day",
      "adherence_for_day",
      "copy_ride_plan",
      "create_day_template",
      "create_exercise",
      "create_program",
      "create_ride_plan",
      "delete_day_template",
      "delete_exercise",
      "delete_program",
      "delete_ride_plan",
      "edit_ride_plan",
      "get_activity",
      "get_activity_streams",
      "get_day_templates",
      "get_ride_plan",
      "get_workout_history",
      "list_activities",
      "list_exercises",
      "list_ride_plan_versions",
      "list_ride_plans",
      "power_curve",
      "progression_for_exercise",
      "remove_day_from_program",
      "remove_exercise_from_day",
      "rename_day_template",
      "rename_program",
      "rename_ride_plan",
      "reorder_day_exercises",
      "reorder_program_days",
      "restore_ride_plan_version",
      "scheme_history_for_day_exercise",
      "set_day_exercise_scheme",
      "set_day_ride_plan",
      "sets_for_exercise",
      "sync_status",
      "training_gaps",
      "training_load",
      "update_exercise",
      "weekly_volume",
      "weight_history",
    ]);

    await client.close();
  });

  it("rejects GET with 405 instead of opening a long-lived stream a serverless invocation can't sustain", async () => {
    const response = await fetch(baseUrl, {
      method: "GET",
      headers: { Accept: "text/event-stream" },
    });
    expect(response.status).toBe(405);
  });

  it("lists every tool for a /mcp-login bearer token", async () => {
    const client = await connectAs("token-a");

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "activity_stats",
      "add_day_to_program",
      "add_exercise_to_day",
      "adherence_for_day",
      "copy_ride_plan",
      "create_day_template",
      "create_exercise",
      "create_program",
      "create_ride_plan",
      "delete_day_template",
      "delete_exercise",
      "delete_program",
      "delete_ride_plan",
      "edit_ride_plan",
      "get_activity",
      "get_activity_streams",
      "get_day_templates",
      "get_ride_plan",
      "get_workout_history",
      "list_activities",
      "list_exercises",
      "list_ride_plan_versions",
      "list_ride_plans",
      "power_curve",
      "progression_for_exercise",
      "remove_day_from_program",
      "remove_exercise_from_day",
      "rename_day_template",
      "rename_program",
      "rename_ride_plan",
      "reorder_day_exercises",
      "reorder_program_days",
      "restore_ride_plan_version",
      "scheme_history_for_day_exercise",
      "set_day_exercise_scheme",
      "set_day_ride_plan",
      "sets_for_exercise",
      "sync_status",
      "training_gaps",
      "training_load",
      "update_exercise",
      "weekly_volume",
      "weight_history",
    ]);

    await client.close();
  });

  // AI-890: the 401 and its resource_metadata pointer are what start OAuth in
  // claude.ai, so they come before the MCP SDK runs, initialize included.
  async function initializeWith(headers: Record<string, string>): Promise<Response> {
    return fetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      }),
    });
  }

  it("answers initialize with no Authorization header with a 401 pointing at the protected resource metadata", async () => {
    const response = await initializeWith({});
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${baseUrl.origin}/.well-known/oauth-protected-resource/api/mcp"`,
    );
    expect(await response.json()).toMatchObject({ error: "unauthorized", error_description: expect.stringContaining("Missing bearer token") });
  });

  it("answers an unknown bearer token with a 401 invalid_token challenge", async () => {
    const response = await initializeWith({ Authorization: "Bearer not-a-real-token" });
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain(`resource_metadata="${baseUrl.origin}/.well-known/oauth-protected-resource/api/mcp"`);
    expect(challenge).toContain('error="invalid_token"');
  });

  it("a client SDK without OAuth sees the 401 as an error, not a session", async () => {
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await expect(client.connect(new StreamableHTTPClientTransport(baseUrl))).rejects.toThrow();
  });

  it("two different logged-in users each see only their own data through the same route", async () => {
    const clientA = await connectAs("token-a");
    const clientB = await connectAs("token-b");

    const [progressionA, setsA, weeklyA, gapsA, templatesA, historyA, schemeHistoryA, adherenceA] = await Promise.all([
      clientA.callTool({ name: "progression_for_exercise", arguments: { exercise_name: "bench" } }),
      clientA.callTool({ name: "sets_for_exercise", arguments: { exercise_name: "bench" } }),
      clientA.callTool({ name: "weekly_volume", arguments: {} }),
      clientA.callTool({ name: "training_gaps", arguments: {} }),
      clientA.callTool({ name: "get_day_templates", arguments: {} }),
      clientA.callTool({ name: "get_workout_history", arguments: {} }),
      clientA.callTool({ name: "scheme_history_for_day_exercise", arguments: { workout_day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } }),
      clientA.callTool({ name: "adherence_for_day", arguments: {} }),
    ]);
    const [progressionB, setsB, weeklyB, gapsB, templatesB, historyB, schemeHistoryB, adherenceB] = await Promise.all([
      clientB.callTool({ name: "progression_for_exercise", arguments: { exercise_name: "bench" } }),
      clientB.callTool({ name: "sets_for_exercise", arguments: { exercise_name: "bench" } }),
      clientB.callTool({ name: "weekly_volume", arguments: {} }),
      clientB.callTool({ name: "training_gaps", arguments: {} }),
      clientB.callTool({ name: "get_day_templates", arguments: {} }),
      clientB.callTool({ name: "get_workout_history", arguments: {} }),
      clientB.callTool({ name: "scheme_history_for_day_exercise", arguments: { workout_day_id: "22222222-2222-4222-8222-222222222222", exercise_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } }),
      clientB.callTool({ name: "adherence_for_day", arguments: {} }),
    ]);

    expect(progressionA.isError).not.toBe(true);
    expect(progressionB.isError).not.toBe(true);
    expect(setsA.isError).not.toBe(true);
    expect(setsB.isError).not.toBe(true);
    expect(templatesA.isError).not.toBe(true);
    expect(templatesB.isError).not.toBe(true);
    expect(historyA.isError).not.toBe(true);
    expect(historyB.isError).not.toBe(true);
    expect(schemeHistoryA.isError).not.toBe(true);
    expect(schemeHistoryB.isError).not.toBe(true);
    expect(adherenceA.isError).not.toBe(true);
    expect(adherenceB.isError).not.toBe(true);
    expect(progressionA.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-a"].progression_for_exercise, null, 2) }]);
    expect(progressionB.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-b"].progression_for_exercise, null, 2) }]);
    expect(setsA.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-a"].sets_for_exercise, null, 2) }]);
    expect(setsB.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-b"].sets_for_exercise, null, 2) }]);
    expect(weeklyA.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-a"].weekly_volume, null, 2) }]);
    expect(weeklyB.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-b"].weekly_volume, null, 2) }]);
    expect(gapsA.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-a"].training_gaps, null, 2) }]);
    expect(gapsB.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-b"].training_gaps, null, 2) }]);
    expect(templatesA.content).toEqual([{ type: "text", text: JSON.stringify(noRide(FIXTURES["user-a"].get_day_templates), null, 2) }]);
    expect(templatesB.content).toEqual([{ type: "text", text: JSON.stringify(noRide(FIXTURES["user-b"].get_day_templates), null, 2) }]);
    expect(historyA.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-a"].get_workout_history, null, 2) }]);
    expect(historyB.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-b"].get_workout_history, null, 2) }]);
    expect(schemeHistoryA.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-a"].scheme_history_for_day_exercise, null, 2) }]);
    expect(schemeHistoryB.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-b"].scheme_history_for_day_exercise, null, 2) }]);
    expect(adherenceA.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-a"].adherence_for_day, null, 2) }]);
    expect(adherenceB.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-b"].adherence_for_day, null, 2) }]);

    await clientA.close();
    await clientB.close();
  });

  it("adherence_for_day forwards no filters when called with no arguments", async () => {
    const client = await connectAs("token-a");

    await client.callTool({ name: "adherence_for_day", arguments: {} });

    expect(rpcCalls).toContainEqual({
      name: "adherence_for_day",
      args: { for_workout_day_id: null, start_date: null, end_date: null },
    });

    await client.close();
  });

  it("adherence_for_day forwards workout_day_id, start_date, and end_date filters to the RPC call", async () => {
    const client = await connectAs("token-a");

    await client.callTool({
      name: "adherence_for_day",
      arguments: { workout_day_id: "11111111-1111-4111-8111-111111111111", start_date: "2026-08-01", end_date: "2026-08-31" },
    });

    expect(rpcCalls).toContainEqual({
      name: "adherence_for_day",
      args: { for_workout_day_id: "11111111-1111-4111-8111-111111111111", start_date: "2026-08-01", end_date: "2026-08-31" },
    });

    await client.close();
  });

  it("adherence_for_day succeeds when the client omits the arguments field entirely", async () => {
    const client = await connectAs("token-a");

    const result = await client.callTool({ name: "adherence_for_day" });

    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-a"].adherence_for_day, null, 2) }]);

    await client.close();
  });

  it("scheme_history_for_day_exercise forwards workout_day_id and exercise_id to the RPC call", async () => {
    const client = await connectAs("token-a");

    await client.callTool({
      name: "scheme_history_for_day_exercise",
      arguments: { workout_day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });

    expect(rpcCalls).toContainEqual({
      name: "scheme_history_for_day_exercise",
      args: { workout_day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });

    await client.close();
  });

  it("get_workout_history forwards no filters when called with no arguments, preserving the full-dump default", async () => {
    const client = await connectAs("token-a");

    await client.callTool({ name: "get_workout_history", arguments: {} });

    expect(rpcCalls).toContainEqual({
      name: "get_workout_history",
      args: { start_date: null, end_date: null, exercise_name: null },
    });

    await client.close();
  });

  it("get_workout_history forwards start_date, end_date, and exercise_name filters to the RPC call", async () => {
    const client = await connectAs("token-a");

    await client.callTool({
      name: "get_workout_history",
      arguments: { start_date: "2026-08-01", end_date: "2026-08-31", exercise_name: "bench" },
    });

    expect(rpcCalls).toContainEqual({
      name: "get_workout_history",
      args: { start_date: "2026-08-01", end_date: "2026-08-31", exercise_name: "bench" },
    });

    await client.close();
  });

  it("get_workout_history succeeds when the client omits the arguments field entirely (spec-compliant, not just {})", async () => {
    const client = await connectAs("token-a");

    const result = await client.callTool({ name: "get_workout_history" });

    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(FIXTURES["user-a"].get_workout_history, null, 2) }]);

    await client.close();
  });

  it("writes the rotated refresh_token back so a session survives repeated calls after Supabase rotates it", async () => {
    const client = await connectAs("token-a");

    const first = await client.callTool({ name: "weekly_volume", arguments: {} });
    const second = await client.callTool({ name: "weekly_volume", arguments: {} });

    expect(first.isError).not.toBe(true);
    expect(second.isError).not.toBe(true);

    await client.close();
  });

  describe("day template write tools", () => {
    it("create_day_template creates a day owned by the caller and returns it", async () => {
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "create_day_template", arguments: { name: "Pull Day" } });

      expect(result.isError).not.toBe(true);
      const [content] = result.content as [{ type: "text"; text: string }];
      const day = JSON.parse(content.text);
      expect(day).toEqual({ id: expect.any(String), name: "Pull Day", position: 0, exerciseIds: [], programId: null });
      expect(TABLES.workout_days.find((d) => d.id === day.id)?.user_id).toBe("user-a");

      await client.close();
    });

    it("rename_day_template renames an existing day and returns it", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "rename_day_template", arguments: { day_id: "11111111-1111-4111-8111-111111111111", name: "Push (v2)" } });

      expect(result.isError).not.toBe(true);
      expect(TABLES.workout_days.find((d) => d.id === "11111111-1111-4111-8111-111111111111")?.name).toBe("Push (v2)");

      await client.close();
    });

    it("rename_day_template errors clearly on a nonexistent day id", async () => {
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "rename_day_template", arguments: { day_id: "99999999-9999-4999-8999-999999999999", name: "X" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "rename_day_template failed: Day template 99999999-9999-4999-8999-999999999999 not found." },
      ]);

      await client.close();
    });

    // AI-899: ride days.
    const PLAN_A = "aaaa0000-0000-4000-8000-000000000001";
    const PLAN_B = "bbbb0000-0000-4000-8000-000000000001";
    function seedPlanHead(userId: string, planId: string, name: string): void {
      TABLES.ride_plan_heads.push({
        id: planId, user_id: userId, plan_id: planId, version: 2, name, definition: { format: 1, items: [] },
        change: "rename", created_at: "2026-12-01T00:00:00+00:00", plan_created_at: "2026-11-01T00:00:00+00:00",
      });
    }

    it("set_day_ride_plan sets and clears the caller's own day's plan", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push", 3);
      seedPlanHead("user-a", PLAN_A, "Zone 4 intervals");
      const client = await connectAs("token-a");

      const set = await client.callTool({ name: "set_day_ride_plan", arguments: { day_id: "11111111-1111-4111-8111-111111111111", ride_plan_id: PLAN_A } });
      expect(set.isError).not.toBe(true);
      expect(set.content).toEqual([
        { type: "text", text: JSON.stringify({ id: "11111111-1111-4111-8111-111111111111", name: "Push", position: 3, ride_plan_id: PLAN_A }, null, 2) },
      ]);
      expect(TABLES.workout_days[0]!.ride_plan_id).toBe(PLAN_A);

      const cleared = await client.callTool({ name: "set_day_ride_plan", arguments: { day_id: "11111111-1111-4111-8111-111111111111", ride_plan_id: null } });
      expect(cleared.isError).not.toBe(true);
      expect(TABLES.workout_days[0]!.ride_plan_id).toBeNull();

      await client.close();
    });

    it("set_day_ride_plan cannot touch another user's day or use another user's plan", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedDay("user-b", "22222222-2222-4222-8222-222222222222", "Pull");
      seedPlanHead("user-a", PLAN_A, "Mine");
      seedPlanHead("user-b", PLAN_B, "Theirs");
      const client = await connectAs("token-a");

      const otherDay = await client.callTool({ name: "set_day_ride_plan", arguments: { day_id: "22222222-2222-4222-8222-222222222222", ride_plan_id: PLAN_A } });
      expect(otherDay.isError).toBe(true);
      expect(otherDay.content).toEqual([
        { type: "text", text: "set_day_ride_plan failed: Day template 22222222-2222-4222-8222-222222222222 not found." },
      ]);
      const otherPlan = await client.callTool({ name: "set_day_ride_plan", arguments: { day_id: "11111111-1111-4111-8111-111111111111", ride_plan_id: PLAN_B } });
      expect(otherPlan.isError).toBe(true);
      expect(otherPlan.content).toEqual([{ type: "text", text: `set_day_ride_plan failed: Ride plan ${PLAN_B} not found` }]);
      const badId = await client.callTool({ name: "set_day_ride_plan", arguments: { day_id: "11111111-1111-4111-8111-111111111111", ride_plan_id: "Mine" } });
      expect(badId.content).toEqual([{ type: "text", text: 'set_day_ride_plan failed: expected a UUID for ride_plan_id, got "Mine".' }]);
      expect(TABLES.workout_days.map((d) => d.ride_plan_id ?? null)).toEqual([null, null]);

      await client.close();
    });

    it("get_day_templates names each day's plan from the caller's live plans, \"(deleted plan)\" otherwise", async () => {
      seedPlanHead("user-a", PLAN_A, "Zone 4 intervals");
      seedPlanHead("user-b", PLAN_B, "Theirs");
      const fixture = FIXTURES["user-a"];
      const original = fixture.get_day_templates;
      fixture.get_day_templates = [
        { workout_day_id: "11111111-1111-4111-8111-111111111111", workout_day_name: "Push", ride_plan_id: PLAN_A },
        { workout_day_id: "33333333-3333-4333-8333-333333333333", workout_day_name: "Gone", ride_plan_id: PLAN_B },
        { workout_day_id: "44444444-4444-4444-8444-444444444444", workout_day_name: "Legs", ride_plan_id: null },
      ];
      try {
        const client = await connectAs("token-a");
        const result = await client.callTool({ name: "get_day_templates", arguments: {} });
        expect(result.isError).not.toBe(true);
        const rows = JSON.parse((result.content as { text: string }[])[0]!.text) as Record<string, unknown>[];
        // PLAN_B is user-b's: not among user-a's live plans, so it reads as deleted.
        expect(rows.map((r) => [r.ride_plan_id, r.ride_plan_name])).toEqual([
          [PLAN_A, "Zone 4 intervals"],
          [PLAN_B, "(deleted plan)"],
          [null, null],
        ]);
        await client.close();
      } finally {
        fixture.get_day_templates = original;
      }
    });

    it("get_workout_history adds the caller's ride sessions' plan, version and completed_at", async () => {
      TABLES.sessions.push(
        { id: "sess-a", user_id: "user-a", ride_plan_id: PLAN_A, ride_plan_version: 2, completed_at: "2026-08-24T18:00:00+00:00" },
        { id: "sess-b", user_id: "user-b", ride_plan_id: PLAN_B, ride_plan_version: 1, completed_at: "2026-08-26T18:00:00+00:00" },
      );
      const clientA = await connectAs("token-a");
      const clientB = await connectAs("token-b");
      const historyA = await clientA.callTool({ name: "get_workout_history", arguments: {} });
      const historyB = await clientB.callTool({ name: "get_workout_history", arguments: {} });
      expect(historyA.content).toEqual([
        {
          type: "text",
          text: JSON.stringify(
            [{ ...(FIXTURES["user-a"].get_workout_history as object[])[0], ride_plan_id: PLAN_A, ride_plan_version: 2, completed_at: "2026-08-24T18:00:00+00:00" }],
            null,
            2,
          ),
        },
      ]);
      expect(JSON.parse((historyB.content as { text: string }[])[0]!.text)).toEqual([
        { ...(FIXTURES["user-b"].get_workout_history as object[])[0], ride_plan_id: PLAN_B, ride_plan_version: 1, completed_at: "2026-08-26T18:00:00+00:00" },
      ]);
      await clientA.close();
      await clientB.close();
    });

    it("get_workout_history bounds the ride session read by the date range", async () => {
      TABLES.sessions.push({ id: "sess-a", user_id: "user-a", performed_on: "2026-08-24", ride_plan_id: PLAN_A, ride_plan_version: 2, completed_at: null });
      const client = await connectAs("token-a");
      // The fake RPC ignores the range; the session read applies it, so sess-a (08-24) is not read.
      const outside = await client.callTool({ name: "get_workout_history", arguments: { start_date: "2026-08-25" } });
      expect(JSON.parse((outside.content as { text: string }[])[0]!.text)[0]).not.toHaveProperty("ride_plan_id");
      const inside = await client.callTool({ name: "get_workout_history", arguments: { start_date: "2026-08-24", end_date: "2026-08-24" } });
      expect(JSON.parse((inside.content as { text: string }[])[0]!.text)[0]).toMatchObject({ ride_plan_id: PLAN_A, ride_plan_version: 2, completed_at: null });
      await client.close();
    });

    it("get_workout_history surfaces a failed ride session read", async () => {
      forcedError = { table: "sessions", op: "select", message: "simulated postgres failure" };
      const client = await connectAs("token-a");
      const result = await client.callTool({ name: "get_workout_history", arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "get_workout_history failed: simulated postgres failure" }]);
      await client.close();
    });

    it("rename_day_template cannot rename another user's day", async () => {
      seedDay("user-b", "22222222-2222-4222-8222-222222222222", "Pull");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "rename_day_template", arguments: { day_id: "22222222-2222-4222-8222-222222222222", name: "Hijacked" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "rename_day_template failed: Day template 22222222-2222-4222-8222-222222222222 not found." },
      ]);
      expect(TABLES.workout_days.find((d) => d.id === "22222222-2222-4222-8222-222222222222")?.name).toBe("Pull");

      await client.close();
    });

    it("rename_day_template surfaces a real lookup failure distinctly from not-found", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      forcedError = { table: "workout_days", op: "select", message: "simulated postgres failure" };
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "rename_day_template", arguments: { day_id: "11111111-1111-4111-8111-111111111111", name: "X" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "rename_day_template failed: simulated postgres failure" }]);

      await client.close();
    });

    it("delete_day_template soft-deletes an existing day and returns confirmation", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0, [{ weight: 225, reps: 5 }]);
      TABLES.workout_day_exercise_scheme_history.push({
        id: nextFakeId("hist"),
        user_id: "user-a",
        workout_day_id: "11111111-1111-4111-8111-111111111111",
        exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        target_sets: [{ weight: 225, reps: 5 }],
      });
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_day_template", arguments: { day_id: "11111111-1111-4111-8111-111111111111" } });

      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: JSON.stringify({ id: "11111111-1111-4111-8111-111111111111", name: "Push", deleted: true }, null, 2) },
      ]);
      // The row must persist (not be removed) so scheme_history_for_day_exercise /
      // adherence_for_day can keep resolving historical data for this day.
      const day = TABLES.workout_days.find((d) => d.id === "11111111-1111-4111-8111-111111111111");
      expect(day).toBeDefined();
      expect(day?.deleted_at).toEqual(expect.any(String));
      expect(TABLES.workout_day_exercises).toContainEqual(expect.objectContaining({ workout_day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
      expect(TABLES.workout_day_exercise_scheme_history).toContainEqual(
        expect.objectContaining({ workout_day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
      );

      await client.close();
    });

    it("delete_day_template cannot delete another user's day", async () => {
      seedDay("user-b", "22222222-2222-4222-8222-222222222222", "Pull");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_day_template", arguments: { day_id: "22222222-2222-4222-8222-222222222222" } });

      expect(result.isError).toBe(true);
      expect(TABLES.workout_days.find((d) => d.id === "22222222-2222-4222-8222-222222222222")?.deleted_at).toBeNull();

      await client.close();
    });

    it("delete_day_template errors clearly on an already-deleted day id, instead of resurrecting it", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push", 0, "2026-09-01T00:00:00.000Z");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_day_template", arguments: { day_id: "11111111-1111-4111-8111-111111111111" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "delete_day_template failed: Day template 11111111-1111-4111-8111-111111111111 not found." },
      ]);

      await client.close();
    });

    it("write tools treat a soft-deleted day id as not found", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push", 0, "2026-09-01T00:00:00.000Z");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      const client = await connectAs("token-a");

      const renameResult = await client.callTool({ name: "rename_day_template", arguments: { day_id: "11111111-1111-4111-8111-111111111111", name: "X" } });
      expect(renameResult.isError).toBe(true);
      expect(renameResult.content).toEqual([
        { type: "text", text: "rename_day_template failed: Day template 11111111-1111-4111-8111-111111111111 not found." },
      ]);

      const addResult = await client.callTool({ name: "add_exercise_to_day", arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });
      expect(addResult.isError).toBe(true);
      expect(addResult.content).toEqual([
        { type: "text", text: "add_exercise_to_day failed: Day template 11111111-1111-4111-8111-111111111111 not found." },
      ]);

      const reorderResult = await client.callTool({ name: "reorder_day_exercises", arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_ids: [] } });
      expect(reorderResult.isError).toBe(true);
      expect(reorderResult.content).toEqual([
        { type: "text", text: "reorder_day_exercises failed: Day template 11111111-1111-4111-8111-111111111111 not found." },
      ]);

      const schemeResult = await client.callTool({
        name: "set_day_exercise_scheme",
        arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sets: [{ weight: 100, reps: 5 }] },
      });
      expect(schemeResult.isError).toBe(true);
      expect(schemeResult.content).toEqual([
        { type: "text", text: "set_day_exercise_scheme failed: Day template 11111111-1111-4111-8111-111111111111 not found." },
      ]);

      await client.close();
    });

    it("create_exercise creates a catalog exercise with defaults applied", async () => {
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "create_exercise", arguments: { name: "Overhead Press" } });

      expect(result.isError).not.toBe(true);
      const [content] = result.content as [{ type: "text"; text: string }];
      const exercise = JSON.parse(content.text);
      expect(exercise).toEqual({
        id: expect.any(String),
        name: "Overhead Press",
        cue: "",
        defaultSets: 3,
        defaultRepLow: 10,
        defaultRepHigh: 12,
      });

      await client.close();
    });

    it("create_exercise honors explicit optional fields", async () => {
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "create_exercise",
        arguments: { name: "Deadlift", cue: "neutral spine", default_sets: 5, default_rep_low: 3, default_rep_high: 5 },
      });

      expect(result.isError).not.toBe(true);
      const [content] = result.content as [{ type: "text"; text: string }];
      expect(JSON.parse(content.text)).toEqual({
        id: expect.any(String),
        name: "Deadlift",
        cue: "neutral spine",
        defaultSets: 5,
        defaultRepLow: 3,
        defaultRepHigh: 5,
      });

      await client.close();
    });

    it("create_exercise rejects an out-of-range default_rep_high", async () => {
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "create_exercise",
        arguments: { name: "Curl", default_rep_high: 41 },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "create_exercise failed: default_rep_high must be an integer between 1 and 40." },
      ]);

      await client.close();
    });

    it("create_exercise rejects an out-of-range default_sets", async () => {
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "create_exercise",
        arguments: { name: "Curl", default_sets: 11 },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "create_exercise failed: default_sets must be an integer between 1 and 10." },
      ]);

      await client.close();
    });

    it("update_exercise patches only the supplied fields, leaving the rest unchanged", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "update_exercise",
        arguments: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", default_sets: 4 },
      });

      expect(result.isError).not.toBe(true);
      const [content] = result.content as [{ type: "text"; text: string }];
      expect(JSON.parse(content.text)).toEqual({
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        name: "Bench Press",
        cue: "",
        defaultSets: 4,
        defaultRepLow: 10,
        defaultRepHigh: 12,
      });
      expect(TABLES.exercises.find((e) => e.id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")).toMatchObject({
        name: "Bench Press",
        cue: "",
        default_sets: 4,
        default_rep_low: 10,
        default_rep_high: 12,
      });

      await client.close();
    });

    it("update_exercise rejects a call with no fields to update", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "update_exercise",
        arguments: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "update_exercise failed: must provide at least one field to update." },
      ]);
      expect(TABLES.exercises.find((e) => e.id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")).toMatchObject({ default_sets: 3 });

      await client.close();
    });

    it("update_exercise rejects a rep range left invalid after the patch", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "update_exercise",
        arguments: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", default_rep_low: 15 },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "update_exercise failed: default_rep_low (15) must be less than or equal to default_rep_high (12)." },
      ]);
      expect(TABLES.exercises.find((e) => e.id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")).toMatchObject({ default_rep_low: 10 });

      await client.close();
    });

    it("update_exercise rejects an out-of-range default_rep_low", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "update_exercise",
        arguments: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", default_rep_low: 0 },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "update_exercise failed: default_rep_low must be an integer between 1 and 40." },
      ]);

      await client.close();
    });

    it("update_exercise errors clearly on a nonexistent exercise id", async () => {
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "update_exercise",
        arguments: { id: "99999999-9999-4999-8999-999999999999", name: "X" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "update_exercise failed: Exercise 99999999-9999-4999-8999-999999999999 not found." },
      ]);

      await client.close();
    });

    it("update_exercise cannot update another user's exercise", async () => {
      seedExercise("user-b", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Row");
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "update_exercise",
        arguments: { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "Hijacked" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "update_exercise failed: Exercise bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb not found." },
      ]);
      expect(TABLES.exercises.find((e) => e.id === "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")?.name).toBe("Row");

      await client.close();
    });

    it("list_exercises returns only the caller's own catalog, in create_exercise's own shape", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedExercise("user-b", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Row");
      const clientA = await connectAs("token-a");
      const clientB = await connectAs("token-b");

      const [resultA, resultB] = await Promise.all([
        clientA.callTool({ name: "list_exercises", arguments: {} }),
        clientB.callTool({ name: "list_exercises", arguments: {} }),
      ]);

      expect(resultA.isError).not.toBe(true);
      expect(resultB.isError).not.toBe(true);
      const [contentA] = resultA.content as [{ type: "text"; text: string }];
      const [contentB] = resultB.content as [{ type: "text"; text: string }];
      expect(JSON.parse(contentA.text)).toEqual([
        { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Bench Press", cue: "", defaultSets: 3, defaultRepLow: 10, defaultRepHigh: 12 },
      ]);
      expect(JSON.parse(contentB.text)).toEqual([
        { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "Row", cue: "", defaultSets: 3, defaultRepLow: 10, defaultRepHigh: 12 },
      ]);

      await clientA.close();
      await clientB.close();
    });

    it("list_exercises excludes soft-deleted exercises, mirroring get_day_templates' handling of soft-deleted days", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedExercise("user-a", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Old Curl", "2026-09-01T00:00:00.000Z");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "list_exercises", arguments: {} });

      expect(result.isError).not.toBe(true);
      const [content] = result.content as [{ type: "text"; text: string }];
      expect(JSON.parse(content.text).map((e: { id: string }) => e.id)).toEqual(["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);

      await client.close();
    });

    it("delete_exercise soft-deletes an unused exercise and returns confirmation", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_exercise", arguments: { exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });

      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: JSON.stringify({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Bench Press", deleted: true }, null, 2) },
      ]);
      const row = TABLES.exercises.find((e) => e.id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
      expect(row).toBeDefined();
      expect(row?.deleted_at).toEqual(expect.any(String));

      await client.close();
    });

    it("delete_exercise excludes the exercise from list_exercises once deleted", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      const client = await connectAs("token-a");

      await client.callTool({ name: "delete_exercise", arguments: { exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });
      const result = await client.callTool({ name: "list_exercises", arguments: {} });

      expect(result.isError).not.toBe(true);
      const [content] = result.content as [{ type: "text"; text: string }];
      expect(JSON.parse(content.text)).toEqual([]);

      await client.close();
    });

    it("delete_exercise rejects an exercise still attached to a day, instead of silently no-op'ing", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0);
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_exercise", arguments: { exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        {
          type: "text",
          text: "delete_exercise failed: Exercise aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa is attached to one or more days; use remove_exercise_from_day to detach it first.",
        },
      ]);
      expect(TABLES.exercises.find((e) => e.id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")?.deleted_at).toBeNull();

      await client.close();
    });

    it("delete_exercise rejects an exercise referenced by logged session_sets even when detached from every day", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedSessionSet("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_exercise", arguments: { exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "delete_exercise failed: Exercise aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa has logged sets or scheme history and cannot be deleted." },
      ]);
      expect(TABLES.exercises.find((e) => e.id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")?.deleted_at).toBeNull();

      await client.close();
    });

    it("delete_exercise rejects an exercise referenced by scheme history even when detached from every day", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      TABLES.workout_day_exercise_scheme_history.push({
        id: nextFakeId("hist"),
        user_id: "user-a",
        workout_day_id: "11111111-1111-4111-8111-111111111111",
        exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        target_sets: [{ weight: 225, reps: 5 }],
      });
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_exercise", arguments: { exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "delete_exercise failed: Exercise aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa has logged sets or scheme history and cannot be deleted." },
      ]);

      await client.close();
    });

    it("delete_exercise cannot delete another user's exercise", async () => {
      seedExercise("user-b", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Row");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_exercise", arguments: { exercise_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "delete_exercise failed: Exercise bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb not found." },
      ]);
      expect(TABLES.exercises.find((e) => e.id === "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")?.deleted_at).toBeNull();

      await client.close();
    });

    it("delete_exercise errors clearly on an already-deleted exercise id, instead of resurrecting it", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press", "2026-09-01T00:00:00.000Z");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_exercise", arguments: { exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "delete_exercise failed: Exercise aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa not found." },
      ]);

      await client.close();
    });

    it("delete_exercise surfaces a real lookup failure distinctly from not-found", async () => {
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      forcedError = { table: "exercises", op: "select", message: "simulated postgres failure" };
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_exercise", arguments: { exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "delete_exercise failed: simulated postgres failure" }]);

      await client.close();
    });

    it("add_exercise_to_day attaches an exercise the caller owns", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "add_exercise_to_day", arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });

      expect(result.isError).not.toBe(true);
      expect(TABLES.workout_day_exercises).toContainEqual(
        expect.objectContaining({ workout_day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", position: 0 }),
      );

      await client.close();
    });

    it("add_exercise_to_day rejects a duplicate attach without creating a second row", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0);
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "add_exercise_to_day", arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "add_exercise_to_day failed: Exercise aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa is already on day 11111111-1111-4111-8111-111111111111." },
      ]);
      expect(TABLES.workout_day_exercises.filter((r) => r.workout_day_id === "11111111-1111-4111-8111-111111111111")).toHaveLength(1);

      await client.close();
    });

    it("add_exercise_to_day cannot attach another user's exercise to the caller's day", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-b", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Row");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "add_exercise_to_day", arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "add_exercise_to_day failed: Exercise bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb not found." },
      ]);

      await client.close();
    });

    it("remove_exercise_from_day detaches only the targeted exercise", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedExercise("user-a", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Incline Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0);
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", 1);
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "remove_exercise_from_day", arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });

      expect(result.isError).not.toBe(true);
      expect(TABLES.workout_day_exercises.map((r) => r.exercise_id)).toEqual(["cccccccc-cccc-4ccc-8ccc-cccccccccccc"]);

      await client.close();
    });

    it("remove_exercise_from_day cannot touch another user's day", async () => {
      seedDay("user-b", "22222222-2222-4222-8222-222222222222", "Pull");
      seedExercise("user-b", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Row");
      seedDayExercise("user-b", "22222222-2222-4222-8222-222222222222", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", 0);
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "remove_exercise_from_day", arguments: { day_id: "22222222-2222-4222-8222-222222222222", exercise_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } });

      expect(result.isError).toBe(true);
      expect(TABLES.workout_day_exercises).toHaveLength(1);

      await client.close();
    });

    it("reorder_day_exercises rewrites order and preserves target_sets across the round-trip", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedExercise("user-a", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Incline Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0, [{ weight: 185, reps: 5 }]);
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", 1);
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "reorder_day_exercises",
        arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_ids: ["cccccccc-cccc-4ccc-8ccc-cccccccccccc", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"] },
      });

      expect(result.isError).not.toBe(true);
      const rows = TABLES.workout_day_exercises
        .filter((r) => r.workout_day_id === "11111111-1111-4111-8111-111111111111")
        .sort((a, b) => (a.position as number) - (b.position as number));
      expect(rows.map((r) => r.exercise_id)).toEqual(["cccccccc-cccc-4ccc-8ccc-cccccccccccc", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);
      expect(rows.find((r) => r.exercise_id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")?.target_sets).toEqual([{ weight: 185, reps: 5 }]);

      await client.close();
    });

    it("reorder_day_exercises rejects a list missing a current member", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedExercise("user-a", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Incline Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0);
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", 1);
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "reorder_day_exercises",
        arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_ids: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"] },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        {
          type: "text",
          text:
            "reorder_day_exercises failed: exercise_ids missing [cccccccc-cccc-4ccc-8ccc-cccccccccccc]. Use add_exercise_to_day/remove_exercise_from_day to change membership instead.",
        },
      ]);
      expect(TABLES.workout_day_exercises.filter((r) => r.workout_day_id === "11111111-1111-4111-8111-111111111111")).toHaveLength(2);

      await client.close();
    });

    it("reorder_day_exercises rejects a list with an id not on the day", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0);
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "reorder_day_exercises",
        arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_ids: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "dddddddd-dddd-4ddd-8ddd-dddddddddddd"] },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        {
          type: "text",
          text:
            "reorder_day_exercises failed: exercise_ids unexpected [dddddddd-dddd-4ddd-8ddd-dddddddddddd]. Use add_exercise_to_day/remove_exercise_from_day to change membership instead.",
        },
      ]);

      await client.close();
    });

    it("reorder_day_exercises rejects a list containing a duplicate id", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0);
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "reorder_day_exercises",
        arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_ids: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"] },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "reorder_day_exercises failed: exercise_ids contains duplicate ids." },
      ]);
      expect(TABLES.workout_day_exercises.filter((r) => r.workout_day_id === "11111111-1111-4111-8111-111111111111")).toHaveLength(1);

      await client.close();
    });

    it("reorder_day_exercises surfaces a real write failure as a clean, prefixed error message", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0);
      forcedError = { table: "workout_day_exercises", op: "insert", message: "simulated postgres failure" };
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "reorder_day_exercises",
        arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_ids: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"] },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "reorder_day_exercises failed: simulated postgres failure" },
      ]);

      await client.close();
    });

    it("set_day_exercise_scheme sets a scheme for one exercise on one day", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0);
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "set_day_exercise_scheme",
        arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sets: [{ weight: 185, reps: 5 }, { weight: 185, reps: 5 }] },
      });

      expect(result.isError).not.toBe(true);
      // The workout_day_exercises.target_sets column stores {weight, reps} pairs only —
      // setNumber is derived from array index on read (see getDayExerciseTargets in
      // supabase.ts), so the stored row must NOT carry setNumber even though the tool's
      // own JSON response (asserted below) does, as a convenience for the caller.
      const row = TABLES.workout_day_exercises.find((r) => r.exercise_id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
      expect(row?.target_sets).toEqual([
        { weight: 185, reps: 5 },
        { weight: 185, reps: 5 },
      ]);
      const [content] = result.content as [{ type: "text"; text: string }];
      expect(JSON.parse(content.text)).toEqual({
        day_id: "11111111-1111-4111-8111-111111111111",
        exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        sets: [
          { setNumber: 1, weight: 185, reps: 5 },
          { setNumber: 2, weight: 185, reps: 5 },
        ],
      });

      await client.close();
    });

    it("set_day_exercise_scheme with null clears an existing scheme", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0, [{ weight: 185, reps: 5 }]);
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "set_day_exercise_scheme",
        arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sets: null },
      });

      expect(result.isError).not.toBe(true);
      const row = TABLES.workout_day_exercises.find((r) => r.exercise_id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
      expect(row?.target_sets).toBeNull();

      await client.close();
    });

    it("set_day_exercise_scheme rejects an out-of-range weight", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      seedDayExercise("user-a", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 0);
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "set_day_exercise_scheme",
        arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sets: [{ weight: 501, reps: 5 }] },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "set_day_exercise_scheme failed: set 1 weight must be between 0 and 500." },
      ]);

      await client.close();
    });

    it("set_day_exercise_scheme errors on a nonexistent exercise id", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "set_day_exercise_scheme",
        arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "88888888-8888-4888-8888-888888888888", sets: null },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "set_day_exercise_scheme failed: Exercise 88888888-8888-4888-8888-888888888888 not found." },
      ]);

      await client.close();
    });

    it("set_day_exercise_scheme rejects an exercise that isn't attached to the day", async () => {
      seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
      seedExercise("user-a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Bench Press");
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "set_day_exercise_scheme",
        arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sets: [{ weight: 100, reps: 10 }] },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "set_day_exercise_scheme failed: Exercise aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa is not on day 11111111-1111-4111-8111-111111111111." },
      ]);

      await client.close();
    });

    describe("non-UUID id arguments", () => {
      it("rename_day_template reports a malformed day_id distinctly from not-found", async () => {
        const client = await connectAs("token-a");
        const result = await client.callTool({ name: "rename_day_template", arguments: { day_id: "MCP Test Curl", name: "X" } });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          { type: "text", text: 'rename_day_template failed: expected a UUID for day_id, got "MCP Test Curl".' },
        ]);
        await client.close();
      });

      it("update_exercise reports a malformed id distinctly from not-found", async () => {
        const client = await connectAs("token-a");
        const result = await client.callTool({ name: "update_exercise", arguments: { id: "MCP Test Curl", name: "X" } });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          { type: "text", text: 'update_exercise failed: expected a UUID for id, got "MCP Test Curl".' },
        ]);
        await client.close();
      });

      it("delete_day_template reports a malformed day_id distinctly from not-found", async () => {
        const client = await connectAs("token-a");
        const result = await client.callTool({ name: "delete_day_template", arguments: { day_id: "MCP Test Curl" } });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          { type: "text", text: 'delete_day_template failed: expected a UUID for day_id, got "MCP Test Curl".' },
        ]);
        await client.close();
      });

      it("add_exercise_to_day reports a malformed day_id before checking exercise_id", async () => {
        const client = await connectAs("token-a");
        const result = await client.callTool({
          name: "add_exercise_to_day",
          arguments: { day_id: "MCP Test Curl", exercise_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          { type: "text", text: 'add_exercise_to_day failed: expected a UUID for day_id, got "MCP Test Curl".' },
        ]);
        await client.close();
      });

      it("add_exercise_to_day reports a malformed exercise_id distinctly from not-found", async () => {
        seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
        const client = await connectAs("token-a");
        const result = await client.callTool({
          name: "add_exercise_to_day",
          arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "MCP Test Curl" },
        });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          { type: "text", text: 'add_exercise_to_day failed: expected a UUID for exercise_id, got "MCP Test Curl".' },
        ]);
        await client.close();
      });

      it("remove_exercise_from_day reports a malformed exercise_id distinctly from not-found", async () => {
        seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
        const client = await connectAs("token-a");
        const result = await client.callTool({
          name: "remove_exercise_from_day",
          arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "MCP Test Curl" },
        });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          { type: "text", text: 'remove_exercise_from_day failed: expected a UUID for exercise_id, got "MCP Test Curl".' },
        ]);
        await client.close();
      });

      it("delete_exercise reports a malformed exercise_id distinctly from not-found", async () => {
        const client = await connectAs("token-a");
        const result = await client.callTool({ name: "delete_exercise", arguments: { exercise_id: "MCP Test Curl" } });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          { type: "text", text: 'delete_exercise failed: expected a UUID for exercise_id, got "MCP Test Curl".' },
        ]);
        await client.close();
      });

      it("reorder_day_exercises reports malformed exercise_ids entries distinctly from a membership mismatch", async () => {
        seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
        const client = await connectAs("token-a");
        const result = await client.callTool({
          name: "reorder_day_exercises",
          arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_ids: ["MCP Test Curl", "also bad"] },
        });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          {
            type: "text",
            text: 'reorder_day_exercises failed: expected UUIDs for exercise_ids, got "MCP Test Curl", "also bad".',
          },
        ]);
        await client.close();
      });

      it("set_day_exercise_scheme reports a malformed exercise_id distinctly from not-found", async () => {
        seedDay("user-a", "11111111-1111-4111-8111-111111111111", "Push");
        const client = await connectAs("token-a");
        const result = await client.callTool({
          name: "set_day_exercise_scheme",
          arguments: { day_id: "11111111-1111-4111-8111-111111111111", exercise_id: "MCP Test Curl", sets: null },
        });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          { type: "text", text: 'set_day_exercise_scheme failed: expected a UUID for exercise_id, got "MCP Test Curl".' },
        ]);
        await client.close();
      });
    });
  });

  describe("program write tools", () => {
    it("create_program creates a program owned by the caller and returns it", async () => {
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "create_program", arguments: { name: "Prep Phase" } });

      expect(result.isError).not.toBe(true);
      const [content] = result.content as [{ type: "text"; text: string }];
      const program = JSON.parse(content.text);
      expect(program).toEqual({ id: expect.any(String), name: "Prep Phase" });
      expect(TABLES.programs.find((p) => p.id === program.id)?.user_id).toBe("user-a");

      await client.close();
    });

    it("rename_program renames an existing program", async () => {
      seedProgram("user-a", "prog-a", "Prep Phase");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "rename_program", arguments: { program_id: "prog-a", name: "Prep Phase (v2)" } });

      expect(result.isError).not.toBe(true);
      expect(TABLES.programs.find((p) => p.id === "prog-a")?.name).toBe("Prep Phase (v2)");

      await client.close();
    });

    it("rename_program errors clearly on a nonexistent program id", async () => {
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "rename_program", arguments: { program_id: "no-such-program", name: "X" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "rename_program failed: Program no-such-program not found." }]);

      await client.close();
    });

    it("rename_program cannot rename another user's program", async () => {
      seedProgram("user-b", "prog-b", "Pull Progression");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "rename_program", arguments: { program_id: "prog-b", name: "Hijacked" } });

      expect(result.isError).toBe(true);
      expect(TABLES.programs.find((p) => p.id === "prog-b")?.name).toBe("Pull Progression");

      await client.close();
    });

    it("delete_program soft-deletes and leaves member days' program assignment untouched", async () => {
      seedProgram("user-a", "prog-a", "Prep Phase");
      seedDay("user-a", "day-a", "Week 1");
      TABLES.workout_days[0].program_id = "prog-a";
      TABLES.workout_days[0].program_position = 0;
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_program", arguments: { program_id: "prog-a" } });

      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: "text", text: JSON.stringify({ id: "prog-a", name: "Prep Phase", deleted: true }, null, 2) }]);
      expect(TABLES.programs.find((p) => p.id === "prog-a")?.deleted_at).toEqual(expect.any(String));
      expect(TABLES.workout_days[0].program_id).toBe("prog-a");
      expect(TABLES.workout_days[0].program_position).toBe(0);

      await client.close();
    });

    it("delete_program treats an already-deleted program id as not found", async () => {
      seedProgram("user-a", "prog-a", "Prep Phase", "2026-09-01T00:00:00.000Z");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "delete_program", arguments: { program_id: "prog-a" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "delete_program failed: Program prog-a not found." }]);

      await client.close();
    });

    it("add_day_to_program assigns an untracked day to a program at position 0", async () => {
      seedProgram("user-a", "prog-a", "Prep Phase");
      seedDay("user-a", "day-a", "Week 1");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "add_day_to_program", arguments: { day_id: "day-a", program_id: "prog-a" } });

      expect(result.isError).not.toBe(true);
      expect(TABLES.workout_days[0]).toMatchObject({ program_id: "prog-a", program_position: 0 });

      await client.close();
    });

    it("add_day_to_program appends after the current highest program_position", async () => {
      seedProgram("user-a", "prog-a", "Prep Phase");
      seedDay("user-a", "day-a", "Week 1");
      seedDay("user-a", "day-b", "Week 2");
      TABLES.workout_days[0].program_id = "prog-a";
      TABLES.workout_days[0].program_position = 0;
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "add_day_to_program", arguments: { day_id: "day-b", program_id: "prog-a" } });

      expect(result.isError).not.toBe(true);
      expect(TABLES.workout_days.find((d) => d.id === "day-b")).toMatchObject({ program_id: "prog-a", program_position: 1 });

      await client.close();
    });

    it("add_day_to_program rejects a day that's already in a program", async () => {
      seedProgram("user-a", "prog-a", "Prep Phase");
      seedDay("user-a", "day-a", "Week 1");
      TABLES.workout_days[0].program_id = "prog-a";
      TABLES.workout_days[0].program_position = 0;
      seedProgram("user-a", "prog-b", "Other Phase");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "add_day_to_program", arguments: { day_id: "day-a", program_id: "prog-b" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "add_day_to_program failed: Day day-a is already in program prog-a; remove it first." },
      ]);

      await client.close();
    });

    it("add_day_to_program errors on a nonexistent program id", async () => {
      seedDay("user-a", "day-a", "Week 1");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "add_day_to_program", arguments: { day_id: "day-a", program_id: "no-such-program" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "add_day_to_program failed: Program no-such-program not found." },
      ]);

      await client.close();
    });

    it("add_day_to_program cannot attach another user's day", async () => {
      seedProgram("user-a", "prog-a", "Prep Phase");
      seedDay("user-b", "day-b", "Week 1");
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "add_day_to_program", arguments: { day_id: "day-b", program_id: "prog-a" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "add_day_to_program failed: Day template day-b not found." }]);

      await client.close();
    });

    it("remove_day_from_program clears assignment", async () => {
      seedProgram("user-a", "prog-a", "Prep Phase");
      seedDay("user-a", "day-a", "Week 1");
      TABLES.workout_days[0].program_id = "prog-a";
      TABLES.workout_days[0].program_position = 0;
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "remove_day_from_program", arguments: { day_id: "day-a" } });

      expect(result.isError).not.toBe(true);
      expect(TABLES.workout_days[0]).toMatchObject({ program_id: null, program_position: null });

      await client.close();
    });

    it("reorder_program_days rewrites order for the program's current membership", async () => {
      seedProgram("user-a", "prog-a", "Prep Phase");
      seedDay("user-a", "day-a", "Week 1");
      seedDay("user-a", "day-b", "Week 2");
      TABLES.workout_days[0].program_id = "prog-a";
      TABLES.workout_days[0].program_position = 0;
      TABLES.workout_days[1].program_id = "prog-a";
      TABLES.workout_days[1].program_position = 1;
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "reorder_program_days",
        arguments: { program_id: "prog-a", day_ids: ["day-b", "day-a"] },
      });

      expect(result.isError).not.toBe(true);
      expect(TABLES.workout_days.find((d) => d.id === "day-b")?.program_position).toBe(0);
      expect(TABLES.workout_days.find((d) => d.id === "day-a")?.program_position).toBe(1);

      await client.close();
    });

    it("reorder_program_days rejects a list missing a current member", async () => {
      seedProgram("user-a", "prog-a", "Prep Phase");
      seedDay("user-a", "day-a", "Week 1");
      seedDay("user-a", "day-b", "Week 2");
      TABLES.workout_days[0].program_id = "prog-a";
      TABLES.workout_days[0].program_position = 0;
      TABLES.workout_days[1].program_id = "prog-a";
      TABLES.workout_days[1].program_position = 1;
      const client = await connectAs("token-a");

      const result = await client.callTool({
        name: "reorder_program_days",
        arguments: { program_id: "prog-a", day_ids: ["day-a"] },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        {
          type: "text",
          text:
            "reorder_program_days failed: day_ids missing [day-b]. Use add_day_to_program/remove_day_from_program to change membership instead.",
        },
      ]);

      await client.close();
    });

    it("create_day_template with program_id appends the new day into that program", async () => {
      seedProgram("user-a", "prog-a", "Prep Phase");
      seedDay("user-a", "day-a", "Week 1");
      TABLES.workout_days[0].program_id = "prog-a";
      TABLES.workout_days[0].program_position = 0;
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "create_day_template", arguments: { name: "Week 2", program_id: "prog-a" } });

      expect(result.isError).not.toBe(true);
      const [content] = result.content as [{ type: "text"; text: string }];
      const day = JSON.parse(content.text);
      expect(TABLES.workout_days.find((d) => d.id === day.id)).toMatchObject({ program_id: "prog-a", program_position: 1 });

      await client.close();
    });

    it("create_day_template errors on a nonexistent program_id without creating the day", async () => {
      const client = await connectAs("token-a");

      const result = await client.callTool({ name: "create_day_template", arguments: { name: "Week 1", program_id: "no-such-program" } });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "create_day_template failed: Program no-such-program not found." },
      ]);
      expect(TABLES.workout_days).toHaveLength(0);

      await client.close();
    });
  });
  describe("ride analytics tools (AI-654)", () => {
    const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    const toRow = (userId: string, id: string, o: object): FakeRow => {
      const row: FakeRow = { id, user_id: userId };
      for (const [k, v] of Object.entries(o)) row[snake(k)] = v;
      return row;
    };

    /** Loads `f` into the fake ride tables as `userId`'s rows, in column names. */
    function seedRides(userId: string, f: RideFixtures): void {
      for (const a of f.activities) TABLES.external_activities.push(toRow(userId, a.id, a));
      f.streams.forEach((st, i) => TABLES.activity_streams.push(toRow(userId, `${userId}-stream-${i}`, st)));
      for (const w of f.bodyWeights) TABLES.body_weights.push(toRow(userId, `${userId}-${w.id}`, w));
      TABLES.athlete_settings.push(toRow(userId, `${userId}-settings`, f.settings));
      for (const e of f.ftpHistory) TABLES.ftp_history.push(toRow(userId, `${userId}-${e.id}`, e));
      for (const d of f.dailyLoad) TABLES.daily_training_load.push(toRow(userId, `${userId}-${d.date}`, d));
      for (const st of f.syncState) TABLES.sync_state.push(toRow(userId, `${userId}-${st.source}`, st));
    }

    const ARGS: Record<(typeof RIDE_TOOL_NAMES)[number], Record<string, unknown>> = {
      list_activities: { limit: 500 },
      get_activity: {},
      activity_stats: {},
      training_load: {},
      power_curve: {},
      weight_history: {},
      sync_status: {},
      get_activity_streams: { streams: ["time", "watts", "heart_rate", "altitude"], resolution: 120 },
    };

    beforeEach(() => {
      // Only Date: the HTTP round trip still needs real timers.
      vi.useFakeTimers({ toFake: ["Date"], now: FIXTURE_NOW });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("answers all eight ride tools from the caller's own rows, as the shared handlers do over the same fixtures", async () => {
      const a = buildUuidRideFixtures(FIXTURE_NOW);
      seedRides("user-a", a.fixtures);
      const expected = createRideToolHandlers((run) => run(fixtureReads(a.fixtures)), {
        now: () => FIXTURE_NOW,
        defaultTimeZone: process.env.SYNC_DEFAULT_TIMEZONE ?? DEFAULT_ATHLETE_TIMEZONE,
      });
      const client = await connectAs("token-a");

      for (const name of RIDE_TOOL_NAMES) {
        const args = name === "get_activity" || name === "get_activity_streams" ? { ...ARGS[name], activity_id: a.ids.outdoor } : ARGS[name];
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, name).toBeFalsy();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const want = await (expected[name] as any)(args);
        expect(result.content, name).toEqual(want.content);
      }

      const listed = await client.callTool({ name: "list_activities", arguments: {} });
      const { activities } = JSON.parse((listed.content as [{ text: string }])[0].text);
      expect(activities.length).toBeGreaterThan(0);
      expect(activities.map((r: { id: string }) => r.id)).not.toContain(a.ids.fragment);
      const sync = await client.callTool({ name: "sync_status", arguments: {} });
      expect((sync.content as [{ text: string }])[0].text).not.toContain("cursor");

      await client.close();
    });

    it("list_activities reads only the newest 2 × limit + 50 rows: one page of 250 for limit 100 over 3000", async () => {
      const a = buildUuidRideFixtures(FIXTURE_NOW);
      const template = a.fixtures.activities.find((x) => x.id === a.ids.outdoor)!;
      const base = Date.parse("2026-11-01T12:00:00.000Z");
      const many = Array.from({ length: 3000 }, (_, i) => ({
        ...template,
        id: `00000000-0000-4000-9000-${i.toString(16).padStart(12, "0")}`,
        sourceId: `bulk-${i}`,
        pairedActivityId: null,
        startedAt: new Date(base - i * 3_600_000).toISOString(),
      }));
      seedRides("user-a", { ...a.fixtures, activities: many, streams: [], bodyWeights: [], ftpHistory: [], dailyLoad: [], syncState: [] });
      const client = await connectAs("token-a");
      rangeRequests.length = 0;

      const listed = await client.callTool({ name: "list_activities", arguments: { limit: 100 } });
      expect(JSON.parse((listed.content as [{ text: string }])[0].text).activities).toHaveLength(100);
      expect(rangeRequests.filter((r) => r.table === "external_activities")).toEqual([{ table: "external_activities", from: 0, to: 249 }]);
      await client.close();
    });

    it("get_activity: malformed id and unknown id", async () => {
      seedRides("user-a", buildUuidRideFixtures(FIXTURE_NOW).fixtures);
      const client = await connectAs("token-a");
      expect((await client.callTool({ name: "get_activity", arguments: { activity_id: "ride-outdoor-1" } })).content).toEqual([
        { type: "text", text: 'get_activity failed: expected a UUID for activity_id, got "ride-outdoor-1".' },
      ]);
      const missing = await client.callTool({ name: "get_activity", arguments: { activity_id: "f0000000-0000-4000-8000-00000000ffff" } });
      expect(missing.isError).toBe(true);
      expect(missing.content).toEqual([{ type: "text", text: "Activity not found" }]);
      await client.close();
    });

    it("scopes every read to the caller: user B sees none of user A's rides, through B's own token", async () => {
      const a = buildUuidRideFixtures(FIXTURE_NOW);
      seedRides("user-a", a.fixtures);
      const clientB = await connectAs("token-b");

      const listed = await clientB.callTool({ name: "list_activities", arguments: {} });
      expect(JSON.parse((listed.content as [{ text: string }])[0].text)).toEqual({ activities: [] });
      const one = await clientB.callTool({ name: "get_activity", arguments: { activity_id: a.ids.outdoor } });
      expect(one.content).toEqual([{ type: "text", text: "Activity not found" }]);
      const sync = await clientB.callTool({ name: "sync_status", arguments: {} });
      expect(JSON.parse((sync.content as [{ text: string }])[0].text)).toEqual({ sources: [] });

      const rideReads = tableReads.filter((r) => (RIDE_TABLES as readonly string[]).includes(r.table));
      expect(rideReads.length).toBeGreaterThan(0);
      for (const r of rideReads) expect(accessTokenOwner.get(r.accessToken)).toBe("user-b");

      await clientB.close();
    });

    it("a ride tool with an invalid bearer token is refused with a 401, with no table read", async () => {
      await expect(connectAs("not-a-real-token")).rejects.toThrow();
      expect(tableReads.filter((r) => (RIDE_TABLES as readonly string[]).includes(r.table))).toEqual([]);
    });

    it("a failing table read is a '<tool> failed:' tool error", async () => {
      const client = await connectAs("token-a");
      forcedError = { table: "sync_state", op: "select", message: "permission denied for table sync_state" };
      const result = await client.callTool({ name: "sync_status", arguments: {} });
      expect(result.content).toEqual([{ type: "text", text: "sync_status failed: permission denied for table sync_state" }]);
      await client.close();
    });
  });
});
