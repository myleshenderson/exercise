/**
 * What the ride plan MCP tools (AI-895) need from a backend: the six DataLayer ride plan
 * methods (AI-894), by name and signature, plus the FTP in use. Declared here rather than
 * picked from `src/data/DataLayer.ts`, because nothing under `src/analysis/` imports
 * `src/data/`; a DataLayer satisfies the six methods structurally. Starkeep hands over its
 * request's DataLayer, the Supabase server the `src/data/supabase.ts` functions over a
 * user-scoped client.
 */
import type { RidePlanCreateInput, RidePlanVersion, RidePlanVersionInput } from "../../types.js";
import type { FtpInUse } from "../rides/handlers.js";

export interface RidePlanPort {
  /** Each live plan's latest version, newest plan first. */
  listRidePlans(): Promise<RidePlanVersion[]>;
  /** The latest version when `version` is omitted; null when missing or deleted. */
  getRidePlan(planId: string, version?: number): Promise<RidePlanVersion | null>;
  /** Newest version first; [] when missing or deleted. */
  listRidePlanVersions(planId: string): Promise<RidePlanVersion[]>;
  /** The plan and its version 1. */
  createRidePlan(input: RidePlanCreateInput): Promise<RidePlanVersion>;
  /** Stores `expectedVersion + 1`; throws `RidePlanConflictError` when the head has moved. */
  addRidePlanVersion(input: RidePlanVersionInput): Promise<RidePlanVersion>;
  /** Soft delete; the versions stay. */
  deleteRidePlan(planId: string): Promise<void>;
  /** The FTP in use now, as `power_curve` reports it (`readFtpInUse`). */
  getFtp(): Promise<FtpInUse>;
}
