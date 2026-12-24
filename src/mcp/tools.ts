import { z } from "zod";
import { editOpSchema, ridePlanDefinitionInputSchema } from "../ridePlans/index.js";

// The 43 MCP tools exposed by every backend (the Vercel/Supabase server in
// api/mcp.ts today, Starkeep next): name, title, description and zod input shape.
// Data access lives in each backend's McpToolHandlers (see ./handlers.ts); nothing
// here may import from api/, src/data/ or @supabase/*. The ride plan tools' input shapes
// are the zod schemas of the ride plan format (src/ridePlans, pure).
//
// Array order is registration order, which is the order tools/list returns them in.
// A tool with `inputSchema: undefined` is registered with no input schema at all
// (not an empty shape): the SDK then skips argument validation for it, which is
// how these tools have always behaved.
//
// Every *_id parameter targets a Postgres `uuid` column, but the schemas stay plain
// z.string(): malformed ids are rejected by the handlers with a tool error (see
// invalidIdError in ./format.ts), not by schema validation.
// The ride plan format in a few lines, appended to the descriptions of the tools that read or
// write a plan's tree (AI-895). Zones are COGGAN_POWER_ZONES (src/metrics/display.ts).
const RIDE_PLAN_FORMAT =
  "Format: {format: 1, items: [...]}. An item is a section {type: \"section\", duration_s (whole seconds), name?, cue? (text shown during it), power?, cadence?} or a repeat {type: \"repeat\", count, skip_last?, name?, items: [...]}; repeats nest. power is a zone {kind: \"zone\", zone: 1 to 7} or a % FTP range {kind: \"pct\", min_pct, max_pct} (inclusive; write a single value as a range, e.g. 93 to 97). Zones 1 to 7 by % FTP lower edge: Z1 0, Z2 56, Z3 76, Z4 91, Z5 106, Z6 121, Z7 151; each zone runs from its lower edge up to, but not including, the next zone's lower edge, and Z7 is open-ended. cadence is {min_rpm, max_rpm} (inclusive). skip_last drops that many trailing items from a repeat's final repetition, so 7 efforts with 6 rests between is one repeat {count: 7, skip_last: 1, items: [effort, rest]}. skip_last must be less than the number of items in the repeat, so removing an item from a repeat that has skip_last may also need skip_last lowered in the same edit_ride_plan call. Editing a section inside a repeat changes every repetition.";

export const TOOL_DEFINITIONS = [
  {
    name: "progression_for_exercise",
    title: "Progression for exercise",
    description:
      "Per-session set count, top weight, and volume for an exercise (matched by partial name), for the authenticated user.",
    inputSchema: { exercise_name: z.string() },
  },
  {
    name: "sets_for_exercise",
    title: "Sets for exercise",
    description:
      "Every individual logged set for an exercise (matched by partial name), ungrouped — performed_on, set_number, weight, and reps — for the authenticated user.",
    inputSchema: { exercise_name: z.string() },
  },
  {
    name: "weekly_volume",
    title: "Weekly volume",
    description: "Sessions and total volume per week for the authenticated user.",
    inputSchema: undefined,
  },
  {
    name: "training_gaps",
    title: "Training gaps",
    description: "Days elapsed between consecutive training sessions for the authenticated user.",
    inputSchema: undefined,
  },
  {
    name: "get_day_templates",
    title: "Day templates",
    description:
      "The authenticated user's day templates with their ordered exercises and each exercise's day-specific progressive scheme, or its uniform defaults when none is set. Each row also carries the day's ride plan: ride_plan_id and ride_plan_name (the plan's current name; both null for a day with no ride, and ride_plan_name \"(deleted plan)\" when the plan was deleted). Set it with set_day_ride_plan.",
    inputSchema: undefined,
  },
  {
    name: "get_workout_history",
    title: "Workout history",
    description:
      "The authenticated user's full raw session history: every session with its date, associated day, and every logged set, unaggregated. A ride session's set rows also carry ride_plan_id, ride_plan_version (the version ridden) and completed_at; a ride-only session (no sets) is one entry with session_id, performed_on, workout_day_id, workout_day_name, ride_plan_id, ride_plan_name, ride_plan_version and completed_at, and no set fields (an exercise_name filter leaves it out). Optionally filter by date range (start_date/end_date) and/or a partial exercise-name match; omit all filters for the full history.",
    inputSchema: {
      start_date: z.string().optional().describe("Only include sessions performed on or after this date (YYYY-MM-DD)."),
      end_date: z.string().optional().describe("Only include sessions performed on or before this date (YYYY-MM-DD)."),
      exercise_name: z.string().optional().describe("Only include sets for exercises whose name partially matches this (case-insensitive)."),
    },
  },
  {
    name: "scheme_history_for_day_exercise",
    title: "Scheme history for day/exercise",
    description:
      "Every recorded progressive-scheme version for a (workout_day_id, exercise_id) pair, ordered by recorded_at, for the authenticated user — use a <= filter on recorded_at and take the latest row to find which scheme was in effect at or before a given date.",
    inputSchema: { workout_day_id: z.string(), exercise_id: z.string() },
  },
  {
    name: "adherence_for_day",
    title: "Adherence for day",
    description:
      "Compares the authenticated user's actual logged sets against the prescribed target for the same (day, exercise) pairing and session date - the scheme actually in effect on that date (via point-in-time history), falling back to the exercise's uniform defaults when no scheme was ever defined. Flags under-/over-shooting on sets, reps, and weight. Optionally filter by workout_day_id and/or a date range (start_date/end_date); omit all filters for every day and date.",
    inputSchema: {
      workout_day_id: z.string().optional().describe("Only include sessions for this workout day."),
      start_date: z.string().optional().describe("Only include sessions performed on or after this date (YYYY-MM-DD)."),
      end_date: z.string().optional().describe("Only include sessions performed on or before this date (YYYY-MM-DD)."),
    },
  },
  {
    name: "create_day_template",
    title: "Create day template",
    description:
      "Creates a new, empty day template for the authenticated user. Returns the new day, including its id. If program_id is given, appends the day to the end of that program.",
    inputSchema: { name: z.string(), program_id: z.string().optional() },
  },
  {
    name: "set_day_ride_plan",
    title: "Set day ride plan",
    description:
      "Sets the ride plan a day template belonging to the authenticated user runs (ride_plan_id from list_ride_plans), or clears it with ride_plan_id null. A day can hold exercises, a ride, or both. A ride day is completed by running the ride in the app's timer, which records the session; get_day_templates shows each day's ride_plan_id and ride_plan_name. The plan must exist and not be deleted. Returns the day with its ride_plan_id.",
    inputSchema: {
      day_id: z.string(),
      ride_plan_id: z.string().nullable().describe("The ride plan the day runs, or null to clear it."),
    },
  },
  {
    name: "rename_day_template",
    title: "Rename day template",
    description: "Renames an existing day template belonging to the authenticated user, targeted by id.",
    inputSchema: { day_id: z.string(), name: z.string() },
  },
  {
    name: "delete_day_template",
    title: "Delete day template",
    description:
      "Soft-deletes a day template belonging to the authenticated user, targeted by id: marks it deleted so it no longer appears in get_day_templates or accepts further edits, but its exercise attachments, scheme history, and any sessions that referenced it are left untouched — historical scheme_history_for_day_exercise/adherence_for_day lookups keep working.",
    inputSchema: { day_id: z.string() },
  },
  {
    name: "create_exercise",
    title: "Create exercise",
    description:
      "Creates a catalog exercise not yet attached to any day, for the authenticated user. Omitted optionals fall back to the same defaults as the exercises table's own column defaults.",
    inputSchema: {
      name: z.string(),
      cue: z.string().optional(),
      default_sets: z.number().optional(),
      default_rep_low: z.number().optional(),
      default_rep_high: z.number().optional(),
    },
  },
  {
    name: "update_exercise",
    title: "Update exercise",
    description:
      "Partially updates a catalog exercise belonging to the authenticated user, targeted by id. Only the fields supplied are changed; any field left out keeps its current value.",
    inputSchema: {
      id: z.string(),
      name: z.string().optional(),
      cue: z.string().optional(),
      default_sets: z.number().optional(),
      default_rep_low: z.number().optional(),
      default_rep_high: z.number().optional(),
    },
  },
  {
    name: "list_exercises",
    title: "List exercises",
    description:
      "Every catalog exercise for the authenticated user, including ones not attached to any day. Excludes soft-deleted exercises.",
    inputSchema: undefined,
  },
  {
    name: "delete_exercise",
    title: "Delete exercise",
    description:
      "Soft-deletes a catalog exercise belonging to the authenticated user, targeted by id: marks it deleted so it no longer appears in list_exercises. Rejected outright if the exercise is still attached to any day or referenced by logged sets/scheme history — detach it from days first via remove_exercise_from_day.",
    inputSchema: { exercise_id: z.string() },
  },
  {
    name: "add_exercise_to_day",
    title: "Add exercise to day",
    description: "Appends an existing catalog exercise to the end of a day template's exercise list, for the authenticated user.",
    inputSchema: { day_id: z.string(), exercise_id: z.string() },
  },
  {
    name: "remove_exercise_from_day",
    title: "Remove exercise from day",
    description: "Removes one exercise from a day template, for the authenticated user. Touches only that one attachment.",
    inputSchema: { day_id: z.string(), exercise_id: z.string() },
  },
  {
    name: "reorder_day_exercises",
    title: "Reorder day exercises",
    description:
      "Rewrites a day template's exercise order for the authenticated user. exercise_ids must be exactly the day's current exercise-id set (same members, any order); membership changes must go through add_exercise_to_day/remove_exercise_from_day instead.",
    inputSchema: { day_id: z.string(), exercise_ids: z.array(z.string()) },
  },
  {
    name: "set_day_exercise_scheme",
    title: "Set day exercise scheme",
    description:
      "Sets the day-specific rep/weight scheme for one exercise on one day, for the authenticated user. null (or an empty array) clears it, reverting that exercise to its own uniform defaults on that day.",
    inputSchema: {
      day_id: z.string(),
      exercise_id: z.string(),
      sets: z.array(z.object({ weight: z.number(), reps: z.number() })).nullable(),
    },
  },
  {
    name: "create_program",
    title: "Create program",
    description: "Creates a new, empty program for the authenticated user. Returns it, including its id.",
    inputSchema: { name: z.string() },
  },
  {
    name: "rename_program",
    title: "Rename program",
    description: "Renames an existing program belonging to the authenticated user, targeted by id.",
    inputSchema: { program_id: z.string(), name: z.string() },
  },
  {
    name: "delete_program",
    title: "Delete program",
    description:
      "Soft-deletes a program belonging to the authenticated user, targeted by id: it's no longer a valid target for other program tools, but member days keep their program_id/program_position (not unassigned), so the program's structure and completion history survive and get_day_templates treats its former days as untracked (always available) in the meantime.",
    inputSchema: { program_id: z.string() },
  },
  {
    name: "add_day_to_program",
    title: "Add day to program",
    description:
      "Assigns an existing day template to a program, appended at the end. Errors if the day already belongs to a program; use remove_day_from_program first to reassign it.",
    inputSchema: { day_id: z.string(), program_id: z.string() },
  },
  {
    name: "remove_day_from_program",
    title: "Remove day from program",
    description: "Clears a day template's program assignment, reverting it to untracked (always available).",
    inputSchema: { day_id: z.string() },
  },
  {
    name: "reorder_program_days",
    title: "Reorder program days",
    description:
      "Rewrites a program's day order for the authenticated user. day_ids must be exactly the program's current membership (same members, any order); membership changes must go through add_day_to_program/remove_day_from_program instead.",
    inputSchema: { program_id: z.string(), day_ids: z.array(z.string()) },
  },
  {
    name: "list_activities",
    title: "List activities",
    description:
      "Rides and other cardio activities (Garmin, Peloton, Strava archive), newest first: time, distance (m and mi), elevation (m and ft), power, intensity, TSS (tss_estimated when no power) and heart rate. Garmin fragments under 60 s are hidden and a Garmin recording of a Peloton class is folded into the Peloton row as paired_with. Optionally filter by UTC date range (start_date/end_date), environment and source, for the authenticated user.",
    inputSchema: {
      start_date: z.string().optional().describe("Only include activities started on or after this UTC day (YYYY-MM-DD)."),
      end_date: z.string().optional().describe("Only include activities started on or before this UTC day (YYYY-MM-DD)."),
      environment: z.enum(["indoor", "outdoor"]).optional().describe("Only include indoor or only outdoor activities."),
      source: z.enum(["garmin", "peloton", "strava_export"]).optional().describe("Only include activities from this source."),
      limit: z.number().optional().describe("Maximum number of activities to return, an integer from 1 to 500 (default 100)."),
    },
  },
  {
    name: "get_activity",
    title: "Get activity",
    description:
      "One activity in full, targeted by id (from list_activities): its stored metrics, the FTP used, time in each power zone (Coggan, % FTP) and heart-rate zone (Friel % LTHR, else % max HR), each distance best effort with the outdoor record time and whether it is the record, the biggest climb and any paired recording, for the authenticated user.",
    inputSchema: { activity_id: z.string() },
  },
  {
    name: "activity_stats",
    title: "Activity stats",
    description:
      "Ride totals (count, moving time, distance with its indoor part, elevation, TSS, work) for the last 4 weeks, year to date, the previous year to the same day of year and all time; the 15 personal-record rows (longest ride, biggest climb, most elevation and 12 distance best efforts, outdoor rides only); and the 5 s, 1 min, 5 min, 20 min and 1 h power bests, as of a day (as_of, default today in the athlete's time zone), for the authenticated user.",
    inputSchema: {
      as_of: z.string().optional().describe("The day (YYYY-MM-DD) the totals and records are taken at, each ride counted on its local day; default today in the athlete's time zone."),
    },
  },
  {
    name: "training_load",
    title: "Training load",
    description:
      "Daily TSS (total and by source) with fitness (CTL), fatigue (ATL) and form (TSB) for the last `days` days, the latest stored day's form with its band (overreaching, productive, grey, fresh, transition), the CTL ramp rate over the last 7 days, and TSS by source for each of the last 12 weeks, for the authenticated user.",
    inputSchema: {
      days: z.number().optional().describe("How many days of daily rows to return, an integer from 7 to 730 (default 90)."),
    },
  },
  {
    name: "power_curve",
    title: "Power curve",
    description:
      "Best power for every stored duration (watts, W/kg at the 7-day average weight, and the activity it came from) over the last `window_days` days or all time, with the estimated FTP (95% of the best 20-minute power in the last 90 days) and the FTP in use with its source (the manual FTP when set, else the latest FTP history entry such as a Peloton FTP test, else the estimate), for the authenticated user.",
    inputSchema: {
      window_days: z.number().optional().describe("Only use activities from the last this many days, an integer from 1 to 3650; omit for all time."),
    },
  },
  {
    name: "weight_history",
    title: "Weight history",
    description:
      "Weigh-ins (kg and lb) for the last `days` days, the 7-day average, the change over 4 weeks and the rate per week (kg and lb), and W/kg (the FTP in use, as power_curve reports it, over the 7-day average) with its rating band, for the authenticated user.",
    inputSchema: {
      days: z.number().optional().describe("How many days of weigh-ins to return, an integer from 7 to 3650 (default 90)."),
    },
  },
  {
    name: "sync_status",
    title: "Sync status",
    description:
      "One row per data source (Garmin activities, Garmin weight, Peloton): when it last ran and last succeeded, items fetched and stored on the last run, the last error, whether the history backfill is complete, and whether the connection needs reconnecting, for the authenticated user.",
    inputSchema: undefined,
  },
  {
    name: "get_activity_streams",
    title: "Get activity streams",
    description:
      "The time-series streams of one activity, targeted by id (from list_activities), for analysing it block by block (interval power, recovery, heart-rate drift, cadence), for the authenticated user. Stream names and units: time (s from the activity start; the start of each sample's bucket), watts (W), heart_rate (bpm), cadence (rpm), speed (m/s), distance (m, cumulative), altitude (m) and resistance (%); unknown names are ignored, and a stream the activity has not stored is left out of streams and units. Stored streams are one value per second; with resolution the window is cut into buckets of ceil(window / resolution) whole seconds (the last may be shorter), so at most resolution samples come back per stream and possibly fewer. Each value is the mean of its bucket's recorded seconds, to one decimal, not a point sample, except distance, which is the value at its bucket's first recorded second (so it lines up with time) rather than a mean. A missing second (e.g. a heart-rate dropout), or a bucket with none recorded, is null, never 0. At most 2,000 samples per stream: a longer window, at full resolution or a resolution above 2,000, is downsampled as if resolution were 2,000; sample_count and interval_s report what was returned. Only the activity's own recording is returned, never a paired recording's streams; paired_activity_id names the partner (or is null), whose streams take a second call.",
    inputSchema: {
      activity_id: z.string(),
      streams: z
        .array(z.string())
        .describe("Streams to return, any of: time, watts, heart_rate, cadence, speed, distance, altitude, resistance."),
      resolution: z
        .number()
        .optional()
        .describe("Target and upper bound on samples per stream, an integer of at least 1: the window is cut into buckets of ceil(window / resolution) whole seconds, which can yield fewer samples (e.g. a 100 s window at resolution 60 gives interval_s 2 and 50 samples); sample_count and interval_s report what was returned. Omit for one per second, up to the 2,000-sample cap."),
      start_s: z.number().optional().describe("Start of the window in whole seconds from the activity start (default 0)."),
      end_s: z.number().optional().describe("End of the window in whole seconds from the activity start (default the end of the longest stream)."),
    },
  },
  {
    name: "list_ride_plans",
    title: "List ride plans",
    description:
      "The authenticated user's saved ride plans (structured indoor rides: timed sections and repeats with power, cadence and cues), newest first: each plan's plan_id, name, current version, total time (total_s and h:mm:ss), step count (the sections a rider goes through, repeats expanded) and time in each power zone. Deleted plans are not listed. Use get_ride_plan for a plan's full tree.",
    inputSchema: undefined,
  },
  {
    name: "get_ride_plan",
    title: "Get ride plan",
    description:
      "One ride plan in full, targeted by plan_id (from list_ride_plans), at its current version or at `version`: every section and repeat with its id, duration, power target (as stored, its zone, its % FTP range, and watts at the FTP in use now, as power_curve reports it), cadence and cue; the totals, step count and time in each zone; and the FTP used. Watts are computed on every read, so a new FTP changes them; with no FTP the targets are % FTP only and ftp_note says FTP is not set. " +
      RIDE_PLAN_FORMAT,
    inputSchema: {
      plan_id: z.string(),
      version: z.number().optional().describe("The version to read, an integer of at least 1; omit for the current version."),
    },
  },
  {
    name: "list_ride_plan_versions",
    title: "List ride plan versions",
    description:
      "Every saved version of one ride plan, newest first: version, name, change (create, edit, rename, restore vN, copy of <plan_id> vN), created_at and total time. Versions are immutable: every write saves a new one, and restore_ride_plan_version brings an old one back as a new version.",
    inputSchema: { plan_id: z.string() },
  },
  {
    name: "create_ride_plan",
    title: "Create ride plan",
    description:
      "Creates a ride plan from `definition` (the format below, without ids): validates it, gives every section and repeat an id, and saves it as version 1. All or nothing: an invalid plan saves nothing and the error lists every problem. With dry_run nothing is saved. The reply is the resulting plan as get_ride_plan shows it, with saved (true or false). " +
      RIDE_PLAN_FORMAT,
    inputSchema: {
      name: z.string().describe("The plan's name, 1 to 80 characters."),
      definition: ridePlanDefinitionInputSchema,
      dry_run: z.boolean().optional().describe("Validate and show the resulting plan without saving it."),
    },
  },
  {
    name: "edit_ride_plan",
    title: "Edit ride plan",
    description:
      "Applies every op in `ops`, in order, to a ride plan's current version and saves the result as a new version (change \"edit\"). Ops: update {op: \"update\", id, set: {duration_s, name, cue, power, cadence (null clears power or cadence) for a section; count, skip_last, name for a repeat}}; insert {op: \"insert\", parent_id (a repeat's id, or null for the top level), index? (default the end), item (a section or repeat without ids)}; move {op: \"move\", id, parent_id, index?}; remove {op: \"remove\", id}. Ids come from get_ride_plan. A section inside a repeat is stored once, so editing it changes every repetition: one update of the rest section of a 7 × (effort, rest) repeat sets all six rests. All or nothing: if any op or the resulting plan is invalid, nothing is saved and the error lists every problem with the id it is about. With expected_version, the edit fails with a conflict when the plan is no longer at that version (re-read it and apply the change again). With dry_run nothing is saved. The reply is the resulting plan as get_ride_plan shows it, with saved and the new version number. " +
      RIDE_PLAN_FORMAT,
    inputSchema: {
      plan_id: z.string(),
      ops: z.array(editOpSchema).describe("The edits, applied in order to a copy; at least one."),
      expected_version: z
        .number()
        .optional()
        .describe("The version the ops were written against (from get_ride_plan); the edit fails with a conflict when the plan has moved on."),
      dry_run: z.boolean().optional().describe("Apply and validate the ops and show the result without saving it."),
    },
  },
  {
    name: "copy_ride_plan",
    title: "Copy ride plan",
    description:
      "Creates a new ride plan whose version 1 is a version of another plan (its current version unless `version` is given), with the same section and repeat ids; change \"copy of <plan_id> v<n>\". The name defaults to \"<name> (copy)\". The reply is the new plan as get_ride_plan shows it, with saved.",
    inputSchema: {
      plan_id: z.string(),
      version: z.number().optional().describe("The version to copy, an integer of at least 1; omit for the current version."),
      name: z.string().optional().describe("The new plan's name, 1 to 80 characters; default \"<name> (copy)\"."),
    },
  },
  {
    name: "rename_ride_plan",
    title: "Rename ride plan",
    description:
      "Renames a ride plan: saves a new version with the same definition and the new name (change \"rename\"). The reply is the plan as get_ride_plan shows it, with saved and the new version number.",
    inputSchema: { plan_id: z.string(), name: z.string().describe("The new name, 1 to 80 characters.") },
  },
  {
    name: "delete_ride_plan",
    title: "Delete ride plan",
    description:
      "Soft-deletes a ride plan: it disappears from list_ride_plans and every other ride plan tool, but its versions are kept, not erased. A plan a day template still runs cannot be deleted: clear it from that day with set_day_ride_plan (ride_plan_id null) first.",
    inputSchema: { plan_id: z.string() },
  },
  {
    name: "restore_ride_plan_version",
    title: "Restore ride plan version",
    description:
      "Undo for ride plans: saves a new version that copies an earlier version exactly (name and definition), by default the one before the current version; change \"restore v<n>\". History is never rewritten, so a restore can itself be undone. A plan with only one version has nothing to restore. The reply is the plan as get_ride_plan shows it, with saved and the new version number.",
    inputSchema: {
      plan_id: z.string(),
      version: z.number().optional().describe("The version to bring back, an integer of at least 1 below the current version; default the current version minus 1."),
    },
  },
] as const satisfies readonly ToolDefinition[];

export type ToolDefinition = {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape | undefined;
};

export type ToolName = (typeof TOOL_DEFINITIONS)[number]["name"];

type InputShapeOf<K extends ToolName> = Extract<(typeof TOOL_DEFINITIONS)[number], { name: K }>["inputSchema"];

// The parsed arguments a tool's handler receives: the zod output of its input
// shape, or an empty object for a tool registered without one.
export type ToolInput<K extends ToolName> =
  InputShapeOf<K> extends infer S extends z.ZodRawShape ? z.infer<z.ZodObject<S>> : Record<string, never>;
