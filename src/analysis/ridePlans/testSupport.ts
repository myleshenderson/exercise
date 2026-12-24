/**
 * Test helpers for the ride plan tools (AI-895): a `RidePlanPort` over the mock DataLayer.
 * The mock names plans `plan-1`, `plan-2`, …, and the tools reject a `plan_id` that is not a
 * UUID (`invalidIdError`, as the Postgres uuid column would), so the port maps each mock id to
 * a stable UUID on the way out and back on the way in, as `src/analysis/rides/testFixtures.ts`
 * does for activity ids.
 */
import { createMockDataLayer } from "../../data/mock.js";
import type { RidePlanVersion } from "../../types.js";
import type { FtpInUse } from "../rides/handlers.js";
import type { RidePlanPort } from "./port.js";

export interface MockRidePlanPort extends RidePlanPort {
  /** The FTP `getFtp` answers; tests change it. */
  ftp: FtpInUse;
  /** Every write the mock DataLayer received, in order. */
  writes: string[];
}

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

export function mockRidePlanPort(ftp: FtpInUse = { ftp_w: 293, source: "manual" }): MockRidePlanPort {
  const db = createMockDataLayer();
  const toUuid = new Map<string, string>();
  const toMock = new Map<string, string>();
  const out = (v: RidePlanVersion): RidePlanVersion => {
    let id = toUuid.get(v.planId);
    if (!id) {
      id = uuid(toUuid.size + 1);
      toUuid.set(v.planId, id);
      toMock.set(id, v.planId);
    }
    return { ...v, planId: id };
  };
  const into = (planId: string) => toMock.get(planId) ?? planId;
  const port: MockRidePlanPort = {
    ftp,
    writes: [],
    listRidePlans: async () => (await db.listRidePlans()).map(out),
    getRidePlan: async (planId, version) => {
      const v = await db.getRidePlan(into(planId), version);
      return v ? out(v) : null;
    },
    listRidePlanVersions: async (planId) => (await db.listRidePlanVersions(into(planId))).map(out),
    createRidePlan: async (input) => {
      port.writes.push(`create ${input.change}`);
      return out(await db.createRidePlan(input));
    },
    addRidePlanVersion: async (input) => {
      port.writes.push(`add ${input.change}`);
      return out(await db.addRidePlanVersion({ ...input, planId: into(input.planId) }));
    },
    deleteRidePlan: async (planId) => {
      port.writes.push("delete");
      await db.deleteRidePlan(into(planId));
    },
    getFtp: async () => port.ftp,
  };
  return port;
}

/** Ids `s_000001`, `r_000002`, … in order of request. */
export function countingIds(): (kind: "section" | "repeat") => string {
  let n = 0;
  return (kind) => `${kind === "section" ? "s" : "r"}_${String(++n).padStart(6, "0")}`;
}
