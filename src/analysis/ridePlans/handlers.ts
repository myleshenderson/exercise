/**
 * The ride plan MCP tools (AI-895, epic AI-892), shared by both backends: the Supabase server
 * (`api/mcp.ts`) supplies a port over a client scoped to the caller's token, Starkeep
 * (`starkeep/handlers.ts`) its request's DataLayer. Same code, so the same rows give the same
 * text on both. The format, validation, ids, edits and watts all come from `src/ridePlans`;
 * nothing here imports `api/`, `src/data/` or Supabase.
 *
 * Output conventions, as the ride tools (`src/analysis/rides/handlers.ts`): JSON through
 * `toolResult`; fields carry a unit suffix (`duration_s`, `min_w`); an absent value is `null`,
 * never a missing key. Timestamps are printed as `Date#toISOString` gives them, so Postgres's
 * `+00:00` form and Starkeep's `Z` form read the same. Watts are never stored: every reply
 * computes them from the FTP in use now (`port.getFtp`, as `power_curve` reports it).
 *
 * Errors: a malformed `plan_id` is `invalidIdError`; a missing or deleted plan is "Ride plan
 * <id> not found"; invalid input is "<tool> failed: …" listing every problem with the id of
 * the section or repeat it is about, and saves nothing; anything a backend throws (including
 * `RidePlanConflictError`, whose message names the current version and says to re-read) is
 * "<tool> failed: <message>" through `catchToolError`.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { catchToolError, invalidIdError, toolError, toolResult } from "../../mcp/format.js";
import type { McpToolHandlers } from "../../mcp/handlers.js";
import type { ToolInput } from "../../mcp/tools.js";
import {
  applyEdits,
  assignIds,
  defaultIdGenerator,
  formatPowerTarget,
  measure,
  resolvePower,
  ridePlanDefinitionSchema,
  summarize,
  targetZone,
  validateDefinition,
  zoneLowerPct,
  zoneName,
  zoneUpperPct,
  type IdGenerator,
  type Item,
  type PowerTarget,
  type RidePlanDefinition,
  type RidePlanError,
  type ZoneNumber,
} from "../../ridePlans/index.js";
import type { RidePlanVersion, RidePlanVersionInput } from "../../types.js";
import type { FtpInUse } from "../rides/handlers.js";
import type { RidePlanPort } from "./port.js";

export const RIDE_PLAN_TOOL_NAMES = [
  "list_ride_plans",
  "get_ride_plan",
  "list_ride_plan_versions",
  "create_ride_plan",
  "edit_ride_plan",
  "copy_ride_plan",
  "rename_ride_plan",
  "delete_ride_plan",
  "restore_ride_plan_version",
] as const;

export type RidePlanToolName = (typeof RIDE_PLAN_TOOL_NAMES)[number];
export type RidePlanToolHandlers = Pick<McpToolHandlers, RidePlanToolName>;

/**
 * Runs `run` with the caller's port. A backend that must first resolve who is calling (the
 * Supabase server) returns its own tool error instead of calling `run`.
 */
export type WithRidePlanPort = (run: (port: RidePlanPort) => Promise<CallToolResult>) => Promise<CallToolResult>;

export interface RidePlanToolOptions {
  /** Section and repeat ids for new items; tests pin it. Default `defaultIdGenerator`. */
  idGenerator?: IdGenerator;
}

/** The storage limit on a plan's name (`ride_plan_versions.name`, `char_length` 1 to 80). */
const MAX_NAME_LENGTH = 80;
const COPY_SUFFIX = " (copy)";
const ZONES: readonly ZoneNumber[] = [1, 2, 3, 4, 5, 6, 7];
const FTP_NOT_SET = "FTP is not set: targets are shown as % FTP only, without watts.";

// ---------------------------------------------------------------------------
// Small helpers

/** A tool error to return as is (bad input, a plan that cannot be read). */
class ToolFailure extends Error {}

/** The tool's own error wrapping: a ToolFailure is its message as is, anything thrown is "<tool> failed: …". */
function guarded(tool: RidePlanToolName, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  return catchToolError(tool, async () => {
    try {
      return await run();
    } catch (e) {
      if (e instanceof ToolFailure) return toolError(e.message);
      throw e;
    }
  });
}

const notFound = (planId: string) => toolError(`Ride plan ${planId} not found`);

/** `Date#toISOString` of a stored instant, so both backends print it alike; as stored when it does not parse. */
function instant(value: string | null): string | null {
  if (value === null) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? value : new Date(t).toISOString();
}

/** "57:00", "1:00:00". */
export function clockTime(totalS: number): string {
  const h = Math.floor(totalS / 3600);
  const m = Math.floor((totalS % 3600) / 60);
  const s = totalS % 60;
  const mm = String(m).padStart(h > 0 ? 2 : 1, "0");
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

function nameParam(tool: RidePlanToolName, param: string, value: string): string {
  const name = value.trim();
  const length = [...name].length;
  if (length < 1 || length > MAX_NAME_LENGTH) {
    throw new ToolFailure(`${tool} failed: ${param} must be 1 to ${MAX_NAME_LENGTH} characters, got ${JSON.stringify(value)}.`);
  }
  return name;
}

function versionParam(tool: RidePlanToolName, param: string, value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ToolFailure(`${tool} failed: ${param} must be an integer of at least 1, got ${value}.`);
  }
  return value;
}

/** One line per problem; an edit op's problem leads with the op (`ops[2]: …`). */
function problems(tool: RidePlanToolName, what: string, errors: readonly RidePlanError[]): ToolFailure {
  const lines = errors.map((e) => `- ${e.path.startsWith("ops") ? `${e.path}: ${e.message}` : e.message}`);
  const count = errors.length === 1 ? "1 problem" : `${errors.length} problems`;
  return new ToolFailure(`${tool} failed: ${what}, so nothing was saved (${count}):\n${lines.join("\n")}`);
}

/** The stored definition, checked against the format; a tool error naming the plan and version when it fails. */
function readDefinition(tool: RidePlanToolName, v: RidePlanVersion): RidePlanDefinition {
  const what = `ride plan ${v.planId} version ${v.version} is stored in a form that is not a valid ride plan`;
  const parsed = ridePlanDefinitionSchema.safeParse(v.definition);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.length > 0 ? i.path.join(".") : "definition"}: ${i.message}`);
    throw new ToolFailure(`${tool} failed: ${what}: ${issues.join("; ")}.`);
  }
  const valid = validateDefinition(parsed.data);
  if (!valid.ok) throw new ToolFailure(`${tool} failed: ${what}: ${valid.errors.map((e) => e.message).join("; ")}.`);
  return parsed.data;
}

/** The FTP to compute watts at: whole positive watts, else none. */
function usableFtp(ftp: FtpInUse): number | null {
  return typeof ftp.ftp_w === "number" && Number.isFinite(ftp.ftp_w) && ftp.ftp_w > 0 ? ftp.ftp_w : null;
}

// ---------------------------------------------------------------------------
// The get_ride_plan shape

/** The target as stored (and as edit_ride_plan takes it), keys in a fixed order. */
function storedPower(p: PowerTarget) {
  return p.kind === "zone" ? { kind: p.kind, zone: p.zone } : { kind: p.kind, min_pct: p.min_pct, max_pct: p.max_pct };
}

/** "91% up to 106% FTP" (a zone, upper edge excluded), "under 56% FTP" (Z1), "151% FTP and up" (Z7), "93–97% FTP". */
function pctText(p: PowerTarget): string {
  if (p.kind === "pct") return p.min_pct === p.max_pct ? `${p.min_pct}% FTP` : `${p.min_pct}–${p.max_pct}% FTP`;
  const upper = zoneUpperPct(p.zone);
  if (p.zone === 1 && upper !== null) return `under ${upper}% FTP`;
  if (upper === null) return `${zoneLowerPct(p.zone)}% FTP and up`;
  return `${zoneLowerPct(p.zone)}% up to ${upper}% FTP`;
}

function powerTarget(p: PowerTarget, ftpW: number | null) {
  const zone = targetZone(p);
  const watts = ftpW === null ? null : resolvePower(p, ftpW);
  return {
    zone,
    zone_name: zoneName(zone),
    pct_ftp: pctText(p),
    watts: ftpW === null ? null : formatPowerTarget(p, ftpW),
    min_w: watts?.min_w ?? null,
    max_w: watts?.max_w ?? null,
  };
}

type RenderedItem =
  | {
      type: "section";
      id: string;
      name: string | null;
      duration_s: number;
      power: ReturnType<typeof storedPower> | null;
      target: ReturnType<typeof powerTarget> | null;
      cadence: { min_rpm: number; max_rpm: number } | null;
      cue: string | null;
    }
  | {
      type: "repeat";
      id: string;
      name: string | null;
      count: number;
      skip_last: number;
      duration_s: number;
      step_count: number;
      items: RenderedItem[];
    };

function renderItem(item: Item, ftpW: number | null): RenderedItem {
  if (item.type === "section") {
    return {
      type: "section",
      id: item.id,
      name: item.name ?? null,
      duration_s: item.duration_s,
      power: item.power ? storedPower(item.power) : null,
      target: item.power ? powerTarget(item.power, ftpW) : null,
      cadence: item.cadence ? { min_rpm: item.cadence.min_rpm, max_rpm: item.cadence.max_rpm } : null,
      cue: item.cue ?? null,
    };
  }
  const { steps, total_s } = measure([item]);
  return {
    type: "repeat",
    id: item.id,
    name: item.name ?? null,
    count: item.count,
    skip_last: item.skip_last ?? 0,
    duration_s: total_s,
    step_count: steps,
    items: item.items.map((child) => renderItem(child, ftpW)),
  };
}

/** Total time, step count and time in each zone (a % FTP range counts toward its midpoint's zone). */
function totals(def: RidePlanDefinition) {
  const sum = summarize(def);
  return {
    total_s: sum.total_s,
    total_time: clockTime(sum.total_s),
    step_count: sum.step_count,
    time_in_zone_s: [
      ...ZONES.map((z) => ({ zone: z, name: zoneName(z), seconds: sum.time_in_zone_s[String(z) as `${ZoneNumber}`] })),
      { zone: null, name: "No power target", seconds: sum.time_in_zone_s.none },
    ],
  };
}

interface PlanMeta {
  planId: string | null;
  version: number;
  name: string;
  change: string;
  createdAt: string | null;
  planCreatedAt: string | null;
}

const metaOf = (v: RidePlanVersion): PlanMeta => ({
  planId: v.planId,
  version: v.version,
  name: v.name,
  change: v.change,
  createdAt: v.createdAt,
  planCreatedAt: v.planCreatedAt,
});

/** The get_ride_plan reply: the plan's version, the FTP used, the totals and the full tree. */
function planBody(meta: PlanMeta, def: RidePlanDefinition, ftp: FtpInUse) {
  const ftpW = usableFtp(ftp);
  return {
    plan_id: meta.planId,
    name: meta.name,
    version: meta.version,
    change: meta.change,
    created_at: instant(meta.createdAt),
    plan_created_at: instant(meta.planCreatedAt),
    ftp_w: ftpW,
    ftp_source: ftpW === null ? null : ftp.source,
    ftp_note: ftpW === null ? FTP_NOT_SET : null,
    ...totals(def),
    items: def.items.map((item) => renderItem(item, ftpW)),
  };
}

/** A write's (or dry run's) reply: whether it was saved, then the resulting plan. */
function writeReply(saved: boolean, meta: PlanMeta, def: RidePlanDefinition, ftp: FtpInUse): CallToolResult {
  return toolResult({ saved, ...planBody(meta, def, ftp) });
}

/** The name `copy_ride_plan` gives by default: "<name> (copy)", the name shortened to fit. */
function copyName(name: string): string {
  const room = MAX_NAME_LENGTH - COPY_SUFFIX.length;
  const chars = [...name];
  return `${chars.length > room ? chars.slice(0, room).join("").trimEnd() : name}${COPY_SUFFIX}`;
}

const conflictMessage = (tool: RidePlanToolName, planId: string, current: number, expected: number) =>
  `${tool} failed: Ride plan ${planId} is at version ${current}, not ${expected}: it changed since it was read. Read version ${current} and apply the change to it.`;

/**
 * `RidePlanConflictError` (src/data/DataLayer.ts), recognised by name: nothing under
 * src/analysis imports src/data.
 */
function isConflict(e: unknown): e is Error & { currentVersion: number } {
  return e instanceof Error && e.name === "RidePlanConflictError" && typeof (e as { currentVersion?: unknown }).currentVersion === "number";
}

/** Saves the next version; a conflict (another save landed first) is a tool error naming the current version. */
async function addVersion(tool: RidePlanToolName, port: RidePlanPort, input: RidePlanVersionInput): Promise<RidePlanVersion> {
  try {
    return await port.addRidePlanVersion(input);
  } catch (e) {
    if (isConflict(e)) throw new ToolFailure(conflictMessage(tool, input.planId, e.currentVersion, input.expectedVersion));
    throw e;
  }
}

// ---------------------------------------------------------------------------
// The handlers

export function createRidePlanToolHandlers(withPort: WithRidePlanPort, opts: RidePlanToolOptions = {}): RidePlanToolHandlers {
  const gen = opts.idGenerator ?? defaultIdGenerator;

  function tool<K extends RidePlanToolName>(
    name: K,
    body: (port: RidePlanPort, input: ToolInput<K>) => Promise<CallToolResult>,
  ): RidePlanToolHandlers[K] {
    const handler = (input: ToolInput<K>) => withPort((port) => guarded(name, () => body(port, input)));
    return handler as RidePlanToolHandlers[K];
  }

  /**
   * A version of a live plan: the current one, or `version`. Not found when the plan is missing
   * or deleted; "has no version" when the plan is there but the version is not.
   */
  async function findVersion(port: RidePlanPort, planId: string, version?: number): Promise<RidePlanVersion | CallToolResult> {
    const found = await port.getRidePlan(planId, version);
    if (found) return found;
    if (version === undefined || !(await port.getRidePlan(planId))) return notFound(planId);
    return toolError(`Ride plan ${planId} has no version ${version}`);
  }

  const isResult = (x: RidePlanVersion | CallToolResult): x is CallToolResult => "content" in x;

  return {
    list_ride_plans: tool("list_ride_plans", async (port) => {
      const heads = await port.listRidePlans();
      return toolResult({
        plans: heads.map((h) => {
          const meta = {
            plan_id: h.planId,
            name: h.name,
            version: h.version,
            change: h.change,
            created_at: instant(h.createdAt),
            plan_created_at: instant(h.planCreatedAt),
          };
          // One unreadable plan does not hide the others: its totals are null, with the reason.
          try {
            return { ...meta, ...totals(readDefinition("list_ride_plans", h)), error: null };
          } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            return { ...meta, total_s: null, total_time: null, step_count: null, time_in_zone_s: null, error: message };
          }
        }),
      });
    }),

    get_ride_plan: tool("get_ride_plan", async (port, input) => {
      const name = "get_ride_plan";
      const invalid = invalidIdError(name, "plan_id", input.plan_id);
      if (invalid) return invalid;
      const version = versionParam(name, "version", input.version);
      const found = await findVersion(port, input.plan_id, version);
      if (isResult(found)) return found;
      const def = readDefinition(name, found);
      return toolResult(planBody(metaOf(found), def, await port.getFtp()));
    }),

    list_ride_plan_versions: tool("list_ride_plan_versions", async (port, input) => {
      const name = "list_ride_plan_versions";
      const invalid = invalidIdError(name, "plan_id", input.plan_id);
      if (invalid) return invalid;
      const versions = await port.listRidePlanVersions(input.plan_id);
      if (versions.length === 0) return notFound(input.plan_id);
      return toolResult({
        plan_id: input.plan_id,
        versions: versions.map((v) => {
          const row = { version: v.version, name: v.name, change: v.change, created_at: instant(v.createdAt) };
          try {
            const total = summarize(readDefinition(name, v)).total_s;
            return { ...row, total_s: total, total_time: clockTime(total), error: null };
          } catch (e) {
            return { ...row, total_s: null, total_time: null, error: e instanceof Error ? e.message : String(e) };
          }
        }),
      });
    }),

    create_ride_plan: tool("create_ride_plan", async (port, input) => {
      const name = "create_ride_plan";
      const planName = nameParam(name, "name", input.name);
      const valid = validateDefinition(input.definition);
      if (!valid.ok) throw problems(name, "the plan is not valid", valid.errors);
      const def = assignIds(input.definition, gen);
      const ftp = await port.getFtp();
      if (input.dry_run) {
        return writeReply(false, { planId: null, version: 1, name: planName, change: "create", createdAt: null, planCreatedAt: null }, def, ftp);
      }
      const saved = await port.createRidePlan({ name: planName, definition: def, change: "create" });
      return writeReply(true, metaOf(saved), def, ftp);
    }),

    edit_ride_plan: tool("edit_ride_plan", async (port, input) => {
      const name = "edit_ride_plan";
      const invalid = invalidIdError(name, "plan_id", input.plan_id);
      if (invalid) return invalid;
      const expected = versionParam(name, "expected_version", input.expected_version);
      if (input.ops.length === 0) throw new ToolFailure(`${name} failed: ops must hold at least one op.`);
      const head = await port.getRidePlan(input.plan_id);
      if (!head) return notFound(input.plan_id);
      if (expected !== undefined && expected !== head.version) {
        return toolError(conflictMessage(name, input.plan_id, head.version, expected));
      }
      const result = applyEdits(readDefinition(name, head), input.ops, gen);
      if (!result.ok) throw problems(name, "the edit is not valid", result.errors);
      const ftp = await port.getFtp();
      if (input.dry_run) {
        const meta = { ...metaOf(head), version: head.version + 1, change: "edit", createdAt: null };
        return writeReply(false, meta, result.definition, ftp);
      }
      const saved = await addVersion(name, port, {
        planId: input.plan_id,
        expectedVersion: head.version,
        name: head.name,
        definition: result.definition,
        change: "edit",
      });
      return writeReply(true, metaOf(saved), result.definition, ftp);
    }),

    copy_ride_plan: tool("copy_ride_plan", async (port, input) => {
      const name = "copy_ride_plan";
      const invalid = invalidIdError(name, "plan_id", input.plan_id);
      if (invalid) return invalid;
      const version = versionParam(name, "version", input.version);
      const newName = input.name === undefined ? undefined : nameParam(name, "name", input.name);
      const source = await findVersion(port, input.plan_id, version);
      if (isResult(source)) return source;
      const def = readDefinition(name, source);
      // Read before the save, so a failed read never reports a write that went through as failed.
      const ftp = await port.getFtp();
      // The stored definition as it is (checked above): a copy, not a re-serialisation.
      const saved = await port.createRidePlan({
        name: newName ?? copyName(source.name),
        definition: source.definition,
        change: `copy of ${source.planId} v${source.version}`,
      });
      return writeReply(true, metaOf(saved), def, ftp);
    }),

    rename_ride_plan: tool("rename_ride_plan", async (port, input) => {
      const name = "rename_ride_plan";
      const invalid = invalidIdError(name, "plan_id", input.plan_id);
      if (invalid) return invalid;
      const newName = nameParam(name, "name", input.name);
      const head = await port.getRidePlan(input.plan_id);
      if (!head) return notFound(input.plan_id);
      const def = readDefinition(name, head);
      if (newName === head.name) {
        throw new ToolFailure(`${name} failed: ride plan ${input.plan_id} is already named ${JSON.stringify(newName)}, so nothing was saved.`);
      }
      const ftp = await port.getFtp();
      const saved = await addVersion(name, port, {
        planId: input.plan_id,
        expectedVersion: head.version,
        name: newName,
        definition: head.definition,
        change: "rename",
      });
      return writeReply(true, metaOf(saved), def, ftp);
    }),

    delete_ride_plan: tool("delete_ride_plan", async (port, input) => {
      const name = "delete_ride_plan";
      const invalid = invalidIdError(name, "plan_id", input.plan_id);
      if (invalid) return invalid;
      const versions = await port.listRidePlanVersions(input.plan_id);
      if (versions.length === 0) return notFound(input.plan_id);
      await port.deleteRidePlan(input.plan_id);
      const n = versions.length;
      return toolResult({
        plan_id: input.plan_id,
        name: versions[0].name,
        deleted: true,
        versions_kept: n,
        message: `Ride plan "${versions[0].name}" is deleted: it no longer appears in list_ride_plans, and its ${n === 1 ? "1 version is" : `${n} versions are`} kept.`,
      });
    }),

    restore_ride_plan_version: tool("restore_ride_plan_version", async (port, input) => {
      const name = "restore_ride_plan_version";
      const invalid = invalidIdError(name, "plan_id", input.plan_id);
      if (invalid) return invalid;
      const requested = versionParam(name, "version", input.version);
      const head = await port.getRidePlan(input.plan_id);
      if (!head) return notFound(input.plan_id);
      if (requested === undefined && head.version === 1) {
        throw new ToolFailure(`${name} failed: ride plan ${input.plan_id} has only one version, so there is nothing to restore.`);
      }
      const target = requested ?? head.version - 1;
      if (target >= head.version) {
        throw new ToolFailure(`${name} failed: version must be below the current version ${head.version}, got ${target}.`);
      }
      const old = await port.getRidePlan(input.plan_id, target);
      if (!old) return toolError(`Ride plan ${input.plan_id} has no version ${target}`);
      const def = readDefinition(name, old);
      const ftp = await port.getFtp();
      // An exact copy: the stored definition as it is (checked above) and its name.
      const saved = await addVersion(name, port, {
        planId: input.plan_id,
        expectedVersion: head.version,
        name: old.name,
        definition: old.definition,
        change: `restore v${target}`,
      });
      return writeReply(true, metaOf(saved), def, ftp);
    }),
  };
}
