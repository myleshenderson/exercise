import type { DataLayer } from "../data/DataLayer";
import type { RidePlanVersion, Session } from "../types";

/** A ride plan reference: a plan's head (no version) or one version of it. */
export interface RidePlanRef {
  planId: string;
  version?: number | null;
}

/** The lookup key of a ref: `planId` for the head, `planId@v` for a version. */
export const ridePlanKey = ({ planId, version }: RidePlanRef): string => (version == null ? planId : `${planId}@${version}`);

/**
 * Reads each distinct ref once (AI-900). A plan that is missing or deleted maps to null. A read
 * that fails is left out (not null), so a passing error never shows as a deleted plan and one bad
 * read never blanks a screen.
 */
export async function fetchRidePlans(db: DataLayer, refs: readonly RidePlanRef[]): Promise<Record<string, RidePlanVersion | null>> {
  const unique = new Map<string, RidePlanRef>();
  for (const r of refs) unique.set(ridePlanKey(r), r);
  const entries = await Promise.all(
    [...unique].map(async ([key, r]) => {
      try {
        return [[key, await db.getRidePlan(r.planId, r.version ?? undefined)] as const];
      } catch {
        return [];
      }
    }),
  );
  return Object.fromEntries(entries.flat());
}

/** The ride a session records, as a ref to the version ridden; null for a strength-only session. */
export const sessionRideRef = (s: Pick<Session, "ridePlanId" | "ridePlanVersion">): RidePlanRef | null =>
  s.ridePlanId === null ? null : { planId: s.ridePlanId, version: s.ridePlanVersion };

/** "Ride: <plan name> (v<n>) completed" for a ride session ("Ride (v<n>) completed" while the name is unread); null for a strength-only session. */
export function rideSessionText(
  s: Pick<Session, "ridePlanId" | "ridePlanVersion" | "completedAt">,
  plans: Record<string, RidePlanVersion | null | undefined>,
): string | null {
  const ref = sessionRideRef(s);
  if (!ref) return null;
  const plan = plans[ridePlanKey(ref)];
  // undefined: not read (yet); null: the plan is gone.
  const name = plan === undefined ? "" : plan === null ? ": deleted plan" : `: ${plan.name}`;
  const version = s.ridePlanVersion == null ? "" : ` (v${s.ridePlanVersion})`;
  return `Ride${name}${version}${s.completedAt ? " completed" : ""}`;
}
