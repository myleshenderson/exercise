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

/**
 * Adds ride_plan_id, ride_plan_version and completed_at to every get_workout_history
 * row whose session is a ride (in `rides`, keyed by session id). Rows of other
 * sessions are left as they are.
 */
export function withSessionRides<R extends { session_id: string }>(
  rows: readonly R[],
  rides: ReadonlyMap<string, SessionRide>,
): (R | (R & SessionRide))[] {
  const byId = new Map([...rides].map(([id, ride]) => [id.toLowerCase(), ride] as const));
  return rows.map((r) => {
    const ride = byId.get(r.session_id.toLowerCase());
    return ride ? { ...r, ...ride } : r;
  });
}
