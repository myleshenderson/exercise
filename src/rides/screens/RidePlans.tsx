import { useCallback } from "react";
import { Link } from "react-router-dom";
import { formatClock } from "../../ridePlans/timer";
import type { RidePlanVersion } from "../../types";
import { ZoneProfileStrip } from "../components";
import { parsePlan, type ParsedPlan } from "../components/ridePlanText";
import { useRideDb } from "../RideDb";
import { useLoad } from "../stats/useLoad";

interface PlanCard {
  plan: RidePlanVersion;
  parsed: ParsedPlan;
}

/** Ride plans (AI-897): the saved plans, each opening the full-screen timer. Editing is through the MCP. */
export default function RidePlans() {
  const db = useRideDb();
  const load = useCallback(
    async (): Promise<PlanCard[]> => (await db.listRidePlans()).map((plan) => ({ plan, parsed: parsePlan(plan.definition) })),
    [db],
  );
  const state = useLoad(load);

  return (
    <div className="space-y-4 p-4" data-ready={state.status === "ready" ? "ride-plans" : undefined}>
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">Ride plans</h1>
        <Link to="/activities" className="text-sm text-blue-700">
          Activities
        </Link>
      </div>
      {state.status === "loading" && <p className="text-sm text-gray-500">Loading…</p>}
      {state.status === "error" && <p className="text-sm text-red-700">Couldn't load your ride plans: {state.message}</p>}
      {state.status === "ready" && state.data.length === 0 && (
        <div className="rounded-xl border border-dashed p-6 text-center text-sm text-gray-600">
          No ride plans yet. Plans are created and edited through the exercise MCP; ask Claude to make one.
        </div>
      )}
      {state.status === "ready" && state.data.length > 0 && (
        <ul className="space-y-2">
          {state.data.map(({ plan, parsed }) => (
            <li key={plan.planId}>
              <Link
                to={`/plans/${encodeURIComponent(plan.planId)}`}
                className="block space-y-2 rounded-xl border p-3 hover:bg-gray-50"
                data-plan-id={plan.planId}
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className="truncate font-medium">{plan.name}</span>
                  <span className="text-sm tabular-nums text-gray-700">{parsed.ok ? formatClock(parsed.total_s) : "Invalid plan"}</span>
                </div>
                {parsed.ok && <ZoneProfileStrip steps={parsed.steps} className="h-8 w-full" label={`${plan.name} zone profile`} />}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
