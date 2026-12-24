/**
 * The six ride plan DataLayer methods (AI-894) over Starkeep's row API,
 * spread into `createStarkeepDataLayerFromRows` (`../starkeep.ts`). Semantics
 * follow `src/data/supabase.ts`; row shapes and ids are `./ridePlanRows.ts`.
 *
 * What Postgres did for free, done by hand:
 * - `ride_plan_heads` (a view) is computed in memory: the live plans, then
 *   the version numbers of their versions, then the head rows by id.
 * - `unique (plan_id, version)` is the version id `<plan_id>:<version>`
 *   written with `ifAbsent`: a version that is already there is not
 *   overwritten, and the writer gets RidePlanConflictError. A tombstoned
 *   version id is stepped past. Conflicts are detected only within one
 *   local store (see addRidePlanVersion).
 * - The append-only rule: nothing here PATCHes or DELETEs a version row.
 * - No transaction: createRidePlan writes the plan, then version 1. A
 *   failure between them leaves a plan with no version, which every read
 *   ignores (as the view does on Supabase).
 */
import {
  RidePlanConflictError,
  assertRidePlanContent,
  assertRidePlanVersionNumber,
  ridePlanNotFound,
  type DataLayer,
} from "../DataLayer.js";
import type { RidePlanVersion } from "../../types.js";
import type { RowClient, Where } from "./rows.js";
import { selectIn } from "./select.js";
import {
  fromRidePlanVersionRow,
  RIDE_PLAN_TABLES as T,
  ridePlanVersionId,
  toRidePlanVersionRow,
  type RidePlanRow,
  type RidePlanVersionRow,
} from "./ridePlanRows.js";

export type RidePlanMethods = Pick<
  DataLayer,
  "listRidePlans" | "getRidePlan" | "listRidePlanVersions" | "createRidePlan" | "addRidePlanVersion" | "deleteRidePlan"
>;

const now = () => new Date().toISOString();

/** How many tombstoned version ids addRidePlanVersion steps past before giving up. */
const MAX_TOMBSTONE_SKIPS = 50;

export function createRidePlans(rows: RowClient): RidePlanMethods {
  async function first<R extends Record<string, unknown>>(table: string, where: Where, order: string[] = []): Promise<R | null> {
    const { rows: found } = await rows.select<R>(table, { where, order, limit: 1 });
    return found[0] ?? null;
  }

  /** The plan row when it exists and is not archived. */
  async function livePlan(planId: string): Promise<RidePlanRow | null> {
    const plan = await first<RidePlanRow>(T.plans, { id: planId });
    return plan && plan.archived_at === null ? plan : null;
  }

  async function headRow(planId: string): Promise<RidePlanVersionRow | null> {
    return first<RidePlanVersionRow>(T.versions, { plan_id: planId }, ["version.desc"]);
  }

  return {
    async listRidePlans() {
      // Newest plan first; the row API appends the primary key, so equal
      // created_at order by id, as supabase.ts's `plan_created_at desc, plan_id`.
      const plans = await rows.selectAll<RidePlanRow>(T.plans, { where: { archived_at: null }, order: ["created_at.desc"] });
      if (plans.length === 0) return [];
      const numbers = await selectIn<{ plan_id: string; version: number }>(rows, T.versions, "plan_id", plans.map((p) => p.id), {
        select: ["plan_id", "version"],
      });
      const latest = new Map<string, number>();
      for (const v of numbers) latest.set(v.plan_id, Math.max(latest.get(v.plan_id) ?? 0, Number(v.version)));
      const heads = await selectIn<RidePlanVersionRow>(
        rows,
        T.versions,
        "id",
        [...latest].map(([planId, version]) => ridePlanVersionId(planId, version)),
      );
      const byPlan = new Map(heads.map((h) => [h.plan_id, h]));
      const out: RidePlanVersion[] = [];
      for (const plan of plans) {
        const head = byPlan.get(plan.id);
        if (head) out.push(fromRidePlanVersionRow(head, plan));
      }
      return out;
    },

    async getRidePlan(planId, version) {
      if (version !== undefined) assertRidePlanVersionNumber(version);
      const plan = await livePlan(planId);
      if (!plan) return null;
      const row =
        version === undefined
          ? await headRow(planId)
          : await first<RidePlanVersionRow>(T.versions, { id: ridePlanVersionId(planId, version) });
      return row ? fromRidePlanVersionRow(row, plan) : null;
    },

    async listRidePlanVersions(planId) {
      const plan = await livePlan(planId);
      if (!plan) return [];
      const versions = await rows.selectAll<RidePlanVersionRow>(T.versions, { where: { plan_id: planId }, order: ["version.desc"] });
      return versions.map((v) => fromRidePlanVersionRow(v, plan));
    },

    async createRidePlan(input) {
      assertRidePlanContent(input);
      const at = now();
      const plan: RidePlanRow = { id: crypto.randomUUID(), created_at: at, archived_at: null };
      await rows.insert(T.plans, plan, { ifAbsent: true });
      const row = toRidePlanVersionRow(plan.id, 1, input, at);
      const { skipped } = await rows.insert(T.versions, row, { ifAbsent: true });
      // A fresh random plan id: a row already holding it means an id collision.
      if (skipped) throw new Error(`Ride plan ${plan.id} version 1 already exists`);
      return fromRidePlanVersionRow(row, plan);
    },

    async addRidePlanVersion(input) {
      assertRidePlanVersionNumber(input.expectedVersion, "expectedVersion");
      assertRidePlanContent(input);
      const plan = await livePlan(input.planId);
      const head = plan ? await headRow(input.planId) : null;
      if (!plan || !head) throw ridePlanNotFound(input.planId);
      const current = Number(head.version);
      if (current !== input.expectedVersion) throw new RidePlanConflictError(input.planId, current, input.expectedVersion);
      // The id is deterministic (`<plan_id>:<version>`), standing in for
      // `unique (plan_id, version)`. That detects a conflict only within this
      // local store: two devices that each save version n+1 offline write the
      // same id, and when they sync the two rows collapse into one, losing one
      // edit. Accepted (AI-894, lead decision): one row per version number is
      // preferred over two rows with the same number. See starkeep/README.md.
      const at = now();
      for (let version = input.expectedVersion + 1, attempt = 0; attempt < MAX_TOMBSTONE_SKIPS; version++, attempt++) {
        assertRidePlanVersionNumber(version);
        const row = toRidePlanVersionRow(input.planId, version, input, at);
        const { skipped } = await rows.insert(T.versions, row, { ifAbsent: true });
        if (!skipped) return fromRidePlanVersionRow(row, plan);
        if (skipped !== "deleted") {
          // A live row: another writer stored this version between the read and the insert.
          const latest = await headRow(input.planId).catch(() => null);
          throw new RidePlanConflictError(input.planId, latest ? Number(latest.version) : version, input.expectedVersion);
        }
        // The sync runtime tombstoned this id (headRow skips it), and an
        // ifAbsent insert never revives a tombstone: take the next number so
        // the plan stays editable. The version returned is the one written.
      }
      throw new Error(
        `Ride plan ${input.planId}: versions ${input.expectedVersion + 1} to ${input.expectedVersion + MAX_TOMBSTONE_SKIPS} were all deleted by the sync runtime`,
      );
    },

    async deleteRidePlan(planId) {
      // A PATCH names the row by id alone, so read first: archiving only a
      // live plan keeps the first archived_at, as supabase.ts's filter does.
      const plan = await livePlan(planId);
      if (plan) await rows.patch(T.plans, { id: planId }, { archived_at: now() });
    },
  };
}
