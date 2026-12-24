// The ride-day fields the day and session tools add to their rows (AI-899), shared by
// both backends (api/mcp.ts, starkeep/handlers.ts) so the text is identical.

/** ride_plan_name for a day whose plan is no longer live (soft-deleted, or not readable). */
export const DELETED_RIDE_PLAN_NAME = "(deleted plan)";

/**
 * Adds `ride_plan_name` after each get_day_templates row's `ride_plan_id`: the plan's
 * current (head) version name, null for a day with no plan, and DELETED_RIDE_PLAN_NAME
 * for a plan not among the live plans. `listLivePlans` (the backend's listRidePlans:
 * live plans only, each at its head version) is only called when a row has a plan.
 */
export async function withRidePlanNames<R extends { ride_plan_id?: string | null }>(
  rows: readonly R[],
  listLivePlans: () => Promise<readonly { planId: string; name: string }[]>,
): Promise<(R & { ride_plan_id: string | null; ride_plan_name: string | null })[]> {
  const hasPlan = rows.some((r) => r.ride_plan_id != null);
  const names = new Map(hasPlan ? (await listLivePlans()).map((p) => [p.planId.toLowerCase(), p.name] as const) : []);
  return rows.map((r) => {
    const planId = r.ride_plan_id ?? null;
    return {
      ...r,
      ride_plan_id: planId,
      ride_plan_name: planId === null ? null : (names.get(planId.toLowerCase()) ?? DELETED_RIDE_PLAN_NAME),
    };
  });
}

/** A ride session's ride columns, as get_workout_history prints them. */
export interface SessionRide {
  ride_plan_id: string;
  ride_plan_version: number;
  completed_at: string | null;
}

/** The session columns every get_workout_history row starts with, plus its set number. */
export interface HistoryRow {
  session_id: string;
  performed_on: string;
  workout_day_id: string | null;
  workout_day_name?: string | null;
  /** null only on a session's set-less row: session_sets.set_number is not null. */
  set_number?: number | null;
}

/** A ride-only session's get_workout_history entry (AI-904): session and ride fields, no set fields. */
export interface RideOnlySessionEntry {
  session_id: string;
  performed_on: string;
  workout_day_id: string | null;
  workout_day_name: string | null;
  ride_plan_id: string;
  ride_plan_name: string;
  ride_plan_version: number;
  completed_at: string | null;
}

/**
 * The ride columns of get_workout_history (AI-899, AI-904), over the RPC's rows (or
 * Starkeep's getWorkoutHistory, which mirrors it) and the ride sessions read separately
 * (`rides`, keyed by session id):
 * - a ride session with sets: each of its rows gains ride_plan_id, ride_plan_version and
 *   completed_at;
 * - a ride-only session (its one row is the set-less one, set_number null; a row without
 *   set_number is not taken for one): that row becomes a RideOnlySessionEntry, with
 *   ride_plan_name as get_day_templates names plans (`listLivePlans` is called only when
 *   there is one) and without the null set fields.
 * Other rows, and the order, are left as they are. An exercise_name filter drops set-less
 * rows, so a ride-only session is listed only without one.
 */
export async function withSessionRides<R extends HistoryRow>(
  rows: readonly R[],
  rides: ReadonlyMap<string, SessionRide>,
  listLivePlans: () => Promise<readonly { planId: string; name: string }[]>,
): Promise<(R | (R & SessionRide) | RideOnlySessionEntry)[]> {
  const byId = new Map([...rides].map(([id, ride]) => [id.toLowerCase(), ride] as const));
  const rideOf = (r: R) => byId.get(r.session_id.toLowerCase());
  const rideOnly = rows.filter((r) => r.set_number === null && rideOf(r) !== undefined);
  const names = (await withRidePlanNames(rideOnly.map((r) => ({ ride_plan_id: rideOf(r)!.ride_plan_id })), listLivePlans)).map(
    (n) => n.ride_plan_name!,
  );
  let next = 0;
  return rows.map((r) => {
    const ride = rideOf(r);
    if (!ride) return r;
    if (r.set_number !== null) return { ...r, ...ride };
    return {
      session_id: r.session_id,
      performed_on: r.performed_on,
      workout_day_id: r.workout_day_id,
      workout_day_name: r.workout_day_name ?? null,
      ride_plan_id: ride.ride_plan_id,
      ride_plan_name: names[next++]!,
      ride_plan_version: ride.ride_plan_version,
      completed_at: ride.completed_at,
    };
  });
}
