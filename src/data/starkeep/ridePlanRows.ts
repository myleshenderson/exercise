/**
 * Ride plan rows on Starkeep (AI-894): the two tables' row shapes, the
 * version id scheme, and the mappers between rows and `RidePlanVersion`.
 *
 * - `ride_plans`: one row per plan, `id` from `crypto.randomUUID()`. Soft
 *   delete is the app column `archived_at` (Supabase `deleted_at`), as on the
 *   strength tables.
 * - `ride_plan_versions`: `id = <plan_id>:<version>`. The deterministic id
 *   stands in for Supabase's `unique (plan_id, version)`: a version is written
 *   with an `ifAbsent` insert, so a second writer of the same version writes
 *   nothing and is told so (`skipped`), which is the conflict. Nothing ever
 *   PATCHes or DELETEs a version row.
 * - `definition` is JSON text (`JSON.stringify`), like
 *   `workout_day_exercises.target_sets`; a cell that does not parse throws
 *   `RideRowJsonError` naming the table, row and column.
 */
import type { RidePlanVersion } from "../../types.js";
import { parseJsonCell } from "./rideRows.js";

export const RIDE_PLAN_TABLES = {
  plans: "ride_plans",
  versions: "ride_plan_versions",
} as const;

export interface RidePlanRow {
  [key: string]: unknown;
  id: string;
  created_at: string;
  archived_at: string | null;
}

export interface RidePlanVersionRow {
  [key: string]: unknown;
  id: string;
  plan_id: string;
  version: number;
  name: string;
  definition: string;
  change: string;
  created_at: string;
}

/** `ride_plan_versions.id`: one id per (plan, version). */
export const ridePlanVersionId = (planId: string, version: number): string => `${planId}:${version}`;

/** The version row to insert. `definition` must already have passed `assertRidePlanContent`. */
export function toRidePlanVersionRow(
  planId: string,
  version: number,
  input: { name: string; definition: unknown; change: string },
  createdAt: string,
): RidePlanVersionRow {
  return {
    id: ridePlanVersionId(planId, version),
    plan_id: planId,
    version,
    name: input.name,
    definition: JSON.stringify(input.definition),
    change: input.change,
    created_at: createdAt,
  };
}

export function fromRidePlanVersionRow(row: RidePlanVersionRow, plan: Pick<RidePlanRow, "created_at">): RidePlanVersion {
  return {
    planId: row.plan_id,
    version: Number(row.version),
    name: row.name,
    definition: parseJsonCell(RIDE_PLAN_TABLES.versions, row, "definition", row.definition),
    change: row.change,
    createdAt: row.created_at,
    planCreatedAt: plan.created_at,
  };
}
