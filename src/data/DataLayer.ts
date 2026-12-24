import type {
  Exercise,
  WorkoutDay,
  Session,
  SetEntry,
  Program,
  ActivitySource,
  ActivityEnvironment,
  ExternalActivity,
  ExternalActivityInput,
  ActivityStream,
  ActivityStreamInput,
  BodyWeight,
  BodyWeightInput,
  AthleteSettings,
  FtpHistoryEntry,
  DailyTrainingLoad,
  SyncState,
  RidePlanVersion,
  RidePlanCreateInput,
  RidePlanVersionInput,
} from "../types.js";

/** athlete_settings' column defaults: what getAthleteSettings() returns when the user has no row. */
export const DEFAULT_ATHLETE_SETTINGS: Readonly<AthleteSettings> = Object.freeze({
  manualFtpW: null,
  lthrBpm: null,
  maxHrBpm: null,
  restingHrBpm: null,
  strengthSessionTss: 50,
  noPowerTssPerHour: 55,
  units: "imperial",
  weekStart: "monday",
});

export interface ExternalActivityFilter {
  from?: string; // inclusive lower bound on startedAt (ISO instant)
  to?: string; // inclusive upper bound on startedAt (ISO instant)
  source?: ActivitySource;
  environment?: ActivityEnvironment;
  /**
   * Caps the number of rows returned (newest first). Must be a non-negative
   * safe integer: 0 returns `[]` without a query; a negative, fractional, NaN or
   * non-finite value throws `RangeError("limit must be a non-negative integer")`
   * (see `assertListLimit`). Same contract in every backend.
   */
  limit?: number;
}

/** completeRideSession's input (AI-898). */
export interface CompleteRideSessionInput {
  workoutDayId: string | null;
  ridePlanId: string;
  ridePlanVersion: number;
  date: string; // YYYY-MM-DD
}

/** A live (not soft-deleted) workout day as the name lookups return it. */
export type DayLookup = Pick<WorkoutDay, "id" | "name" | "position" | "programId" | "programPosition">;

export interface DataLayer {
  listExercises(): Promise<Exercise[]>;
  getExercise(id: string): Promise<Exercise | null>;
  createExercise(input: Omit<Exercise, "id">): Promise<Exercise>;
  // Only fields present (non-undefined) in `patch` change. Throws when no
  // exercise has that id.
  updateExercise(id: string, patch: Partial<Omit<Exercise, "id">>): Promise<Exercise>;
  // Soft-deletes the exercise (it drops out of listExercises). The Starkeep
  // backend refuses (ExerciseInUseError) while the exercise is attached to a
  // day or has logged sets or scheme history; Supabase leaves that check to
  // its MCP caller (api/mcp.ts exerciseUsage).
  deleteExercise(id: string): Promise<void>;

  // Exact, case-sensitive name lookups over live (not soft-deleted) rows. With
  // several matches, the earliest created wins. null when nothing matches.
  findDayByName(name: string): Promise<DayLookup | null>;
  findExerciseByName(name: string): Promise<Exercise | null>;
  findProgramByName(name: string): Promise<Program | null>;

  // Adds the starter exercises and day templates (seed.ts) for a user who has
  // none, at most once per user however many callers race (exercise-c9l).
  // Each backend guards it its own way: Supabase and the mock with a claim
  // (seedWithClaim, 0014_seed_claims.sql), Starkeep with fixed starter ids and
  // `ifAbsent` inserts. Called through ensureSeeded().
  seedStarterData(): Promise<void>;

  getWorkoutDays(): Promise<WorkoutDay[]>;
  getDayExercises(dayId: string): Promise<Exercise[]>;
  createDay(name: string): Promise<WorkoutDay>;
  deleteDay(id: string): Promise<void>;
  addExerciseToDay(dayId: string, exerciseId: string): Promise<void>;
  removeExerciseFromDay(dayId: string, exerciseId: string): Promise<void>;
  updateDayExercises(dayId: string, exerciseIds: string[]): Promise<void>;
  updateDayName(dayId: string, name: string): Promise<void>;
  createProgram(name: string): Promise<Program>;
  renameProgram(programId: string, name: string): Promise<void>;
  deleteProgram(programId: string): Promise<void>;
  addDayToProgram(dayId: string, programId: string): Promise<void>;
  removeDayFromProgram(dayId: string): Promise<void>;
  reorderProgramDays(programId: string, dayIds: string[]): Promise<void>;
  getDayExerciseTargets(dayId: string): Promise<Record<string, SetEntry[]>>;
  setDayExerciseTarget(dayId: string, exerciseId: string, sets: SetEntry[] | null): Promise<void>;
  getSchemeHistory(dayId: string, exerciseId: string): Promise<{ targetSets: SetEntry[] | null; recordedAt: string }[]>;

  getLastSetsForExercise(exerciseId: string, beforeDate: string): Promise<SetEntry[]>;

  startSession(workoutDayId: string | null, date: string): Promise<Session>;
  getSession(id: string): Promise<Session | null>;
  getLastSessionForDay(workoutDayId: string): Promise<Session | null>;
  getSessionForDayAndDate(workoutDayId: string, date: string): Promise<Session | null>;
  logExercise(sessionId: string, exerciseId: string, sets: SetEntry[]): Promise<void>;
  getExerciseHistory(exerciseId: string): Promise<Session[]>;
  listSessions(): Promise<Session[]>;
  deleteSession(id: string): Promise<void>;

  // Ride days (AI-898). setDayRidePlan sets (or, with null, clears) the ride a
  // live day runs. It throws `ridePlanNotFound` when the plan is missing or
  // deleted, and `dayNotFound` when the day is missing or deleted.
  setDayRidePlan(dayId: string, ridePlanId: string | null): Promise<void>;
  // Records a finished ride. Reuses the session getSessionForDayAndDate finds
  // for that day and date (with no day: the latest day-less session on that
  // date already holding this plan), else starts one; then sets the plan, the
  // version ridden and completedAt. completedAt keeps its first value while
  // the plan and version stay the same, so a second call for the same day,
  // date and ride returns the same session unchanged.
  // Throws `ridePlanNotFound` when that version of the plan cannot be read
  // (missing, or the plan deleted), and `dayNotFound` when no day has that id
  // (a soft-deleted day still records the ride, as startSession allows).
  completeRideSession(input: CompleteRideSessionInput): Promise<Session>;

  // Ride analytics (AI-631). Activities never carry providerPayload on reads.
  listExternalActivities(f: ExternalActivityFilter): Promise<ExternalActivity[]>; // newest first
  getExternalActivity(id: string): Promise<ExternalActivity | null>;
  // Upserts on (user, source, sourceId); every column is replaced, omitted
  // optional fields become null/false. Returns the stored rows. Throws when a
  // row's providerPayload is null or undefined (the column is not null).
  upsertExternalActivities(rows: ExternalActivityInput[]): Promise<ExternalActivity[]>;
  getActivityStreams(activityId: string): Promise<ActivityStream[]>; // ordered by channel
  // Replaces the activity's streams: channels not passed are deleted (an empty
  // list deletes them all), the rest upsert on (activityId, channel).
  replaceActivityStreams(activityId: string, streams: ActivityStreamInput[]): Promise<void>;
  listBodyWeights(from: string, to: string): Promise<BodyWeight[]>; // measuredAt in [from, to], oldest first
  upsertBodyWeights(rows: BodyWeightInput[]): Promise<void>; // on (user, source, sourceId)
  getAthleteSettings(): Promise<AthleteSettings>; // DEFAULT_ATHLETE_SETTINGS when no row exists
  saveAthleteSettings(patch: Partial<AthleteSettings>): Promise<AthleteSettings>; // only defined fields change
  listFtpHistory(): Promise<FtpHistoryEntry[]>; // oldest effectiveFrom first
  // Inserts; a second entry with the same (effectiveFrom, source) is rejected.
  addFtpHistoryEntry(entry: Omit<FtpHistoryEntry, "id">): Promise<FtpHistoryEntry>;
  listDailyTrainingLoad(from: string, to: string): Promise<DailyTrainingLoad[]>; // date in [from, to], oldest first
  upsertDailyTrainingLoad(rows: DailyTrainingLoad[]): Promise<void>; // on (user, date)
  listSyncState(): Promise<SyncState[]>; // ordered by source

  // Ride plans (AI-894): immutable versions. A plan that is soft-deleted, or
  // that has no version (a create that failed between its two writes), is
  // invisible to every read and refuses new versions.
  listRidePlans(): Promise<RidePlanVersion[]>; // each plan's latest version, newest planCreatedAt first
  // The latest version when `version` is omitted; null when the plan or the
  // version does not exist or the plan is deleted.
  getRidePlan(planId: string, version?: number): Promise<RidePlanVersion | null>;
  listRidePlanVersions(planId: string): Promise<RidePlanVersion[]>; // newest version first; [] if missing or deleted
  createRidePlan(input: RidePlanCreateInput): Promise<RidePlanVersion>; // the plan and its version 1
  // Stores version `expectedVersion + 1`. Throws RidePlanConflictError when
  // the plan's latest version is not `expectedVersion` (someone saved first),
  // and `Ride plan <id> not found` when the plan is missing or deleted.
  addRidePlanVersion(input: RidePlanVersionInput): Promise<RidePlanVersion>;
  // Soft delete: the plan drops out of every read; its versions stay. A
  // missing or already deleted plan is not an error (as deleteDay). Throws
  // `ridePlanInUse` while a live (not deleted) workout day runs the plan
  // (AI-898), so no day is left pointing at a deleted ride.
  deleteRidePlan(planId: string): Promise<void>;
}

/** Validates `ExternalActivityFilter.limit`; `undefined` means no cap. Shared by the Supabase and mock backends. */
export function assertListLimit(limit: number | undefined): void {
  if (limit !== undefined && !(Number.isSafeInteger(limit) && limit >= 0)) {
    throw new RangeError("limit must be a non-negative integer");
  }
}

/**
 * provider_payload is `not null`, and PostgREST rejects a whole bulk upsert
 * (PGRST102) when one row omits a key the others carry, so a missing payload is
 * refused up front with a message that names the row.
 */
export function assertProviderPayloads(rows: readonly ExternalActivityInput[]): void {
  for (const r of rows) {
    if (r.providerPayload === undefined || r.providerPayload === null) {
      throw new Error(`external activity ${r.source}/${r.sourceId} has no providerPayload; it is required (provider_payload is not null)`);
    }
  }
}

/** Thrown by addRidePlanVersion when the plan has moved past the version the caller edited. */
export class RidePlanConflictError extends Error {
  readonly planId: string;
  readonly currentVersion: number;
  readonly expectedVersion: number;
  constructor(planId: string, currentVersion: number, expectedVersion: number) {
    super(
      `Ride plan ${planId} is at version ${currentVersion}, not ${expectedVersion}: it changed since it was read. Read version ${currentVersion} and apply the change to it.`,
    );
    this.name = "RidePlanConflictError";
    this.planId = planId;
    this.currentVersion = currentVersion;
    this.expectedVersion = expectedVersion;
  }
}

/** The error every backend throws for a ride plan that is missing or deleted. */
export const ridePlanNotFound = (planId: string): Error => new Error(`Ride plan ${planId} not found`);

/** The error every backend's deleteRidePlan throws while a live workout day runs that plan (AI-898). */
export const ridePlanInUse = (planId: string, dayName: string): Error =>
  new Error(`Ride plan ${planId} is used by day "${dayName}"; clear it with set_day_ride_plan first`);

/** The error every backend throws for a workout day that is missing or deleted (AI-898). */
export const dayNotFound = (dayId: string): Error => new Error(`Workout day ${dayId} not found`);

/** A completed session counts its day done: it has a set, or a finished ride (AI-898). */
export const sessionCompletesDay = (s: Pick<Session, "exercises" | "completedAt">): boolean =>
  s.exercises.length > 0 || s.completedAt !== null;

/** Whether a stored session (snake_case row or Session) already records this ride and version. */
export function sameRide(
  s: { ride_plan_id?: unknown; ride_plan_version?: unknown; ridePlanId?: unknown; ridePlanVersion?: unknown } | null | undefined,
  input: Pick<CompleteRideSessionInput, "ridePlanId" | "ridePlanVersion">,
): boolean {
  if (!s) return false;
  const planId = s.ridePlanId ?? s.ride_plan_id;
  const version = s.ridePlanVersion ?? s.ride_plan_version;
  return planId === input.ridePlanId && version != null && Number(version) === input.ridePlanVersion;
}

/** completeRideSession's checks shared by every backend: a YYYY-MM-DD date and a version number. */
export function assertCompleteRideSessionInput(input: CompleteRideSessionInput): void {
  if (typeof input.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
    throw new RangeError(`date must be YYYY-MM-DD, got ${JSON.stringify(input.date)}`);
  }
  assertRidePlanVersionNumber(input.ridePlanVersion, "ridePlanVersion");
}

/** The largest Postgres `integer`, the type of ride_plan_versions.version. */
const MAX_PG_INTEGER = 2147483647;

/**
 * A version number: an integer from 1 (`check (version >= 1)`) to the
 * largest Postgres `integer`. An `expectedVersion` must leave room for the
 * version after it.
 */
export function assertRidePlanVersionNumber(version: number, what = "version"): void {
  const max = what === "expectedVersion" ? MAX_PG_INTEGER - 1 : MAX_PG_INTEGER;
  if (!(Number.isInteger(version) && version >= 1 && version <= max)) {
    throw new RangeError(`${what} must be an integer from 1 to ${max}, got ${String(version)}`);
  }
}

/** A lone UTF-16 surrogate: a high one not followed by a low one, or a low one not preceded by a high one. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Why Postgres would refuse this text (U+0000, 22P05, or a lone surrogate, which is not UTF-8), or null. */
function unstorableText(text: string): string | null {
  if (text.includes("\u0000")) return "a U+0000 character";
  if (LONE_SURROGATE.test(text)) return "a lone UTF-16 surrogate";
  return null;
}

/**
 * The columns' constraints, checked up front in every backend so all three
 * refuse the same input: `name` 1 to 80 characters (`char_length` counts code
 * points), `change` a string, and a `definition` that is JSON and not null
 * (`definition jsonb not null`). No text anywhere (`name`, `change`, and every
 * key and string value of `definition`, at any depth) may hold U+0000 or a
 * lone surrogate: Postgres text and jsonb refuse both.
 */
export function assertRidePlanContent(input: RidePlanCreateInput): void {
  const length = typeof input.name === "string" ? [...input.name].length : -1;
  if (length < 1 || length > 80) throw new RangeError(`ride plan name must be 1 to 80 characters, got ${JSON.stringify(input.name)}`);
  if (typeof input.change !== "string") throw new TypeError("ride plan change must be a string");
  for (const field of ["name", "change"] as const) {
    const why = unstorableText(input[field]);
    if (why) throw new TypeError(`ride plan ${field} holds ${why}, which Postgres cannot store`);
  }
  if (input.definition === null || input.definition === undefined) throw new TypeError("ride plan definition is required");
  let json: string | undefined;
  let bad: string | null = null;
  try {
    // The replacer sees every key and value at every depth (after toJSON),
    // which is exactly what is sent and stored.
    json = JSON.stringify(input.definition, (key: string, value: unknown) => {
      if (bad === null) {
        const keyWhy = unstorableText(key);
        const valueWhy = typeof value === "string" ? unstorableText(value) : null;
        if (keyWhy) bad = `a key holding ${keyWhy}`;
        else if (valueWhy) bad = `a string value holding ${valueWhy}`;
      }
      return value;
    });
  } catch (err) {
    throw new TypeError(`ride plan definition is not JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  // JSON.stringify gives undefined for a function or symbol and "null" for NaN or
  // Infinity, which PostgREST would send as SQL null.
  if (json === undefined || json === "null") throw new TypeError("ride plan definition is not JSON");
  if (bad) throw new TypeError(`ride plan definition has ${bad}, which jsonb cannot store`);
}

/** `definition` as JSON round-trips it (jsonb on Supabase, text on Starkeep), so the mock stores what they would. */
export const asStoredJson = (definition: unknown): unknown => JSON.parse(JSON.stringify(definition));
