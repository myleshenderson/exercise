/** Reading a stored ride plan and the text the library and timer show for it (AI-897). */
import {
  flatten,
  formatPowerTarget,
  ridePlanDefinitionSchema,
  validateDefinition,
  zoneLowerPct,
  zoneName,
  zoneUpperPct,
  type CadenceTarget,
  type PowerTarget,
  type RidePlanDefinition,
  type Step,
  type ZoneNumber,
} from "../../ridePlans";

export type ParsedPlan = { ok: true; definition: RidePlanDefinition; steps: Step[]; total_s: number } | { ok: false; message: string };

/** A stored definition checked by the schema and the format's rules, then flattened. */
export function parsePlan(definition: unknown): ParsedPlan {
  const parsed = ridePlanDefinitionSchema.safeParse(definition);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Invalid ride plan" };
  const valid = validateDefinition(parsed.data);
  if (!valid.ok) {
    const e = valid.errors[0];
    return { ok: false, message: e ? `${e.path}: ${e.message}` : "Invalid ride plan" };
  }
  const steps = flatten(parsed.data);
  if (steps.length === 0) return { ok: false, message: "This plan has no timed sections" };
  return { ok: true, definition: parsed.data, steps, total_s: steps.reduce((t, s) => t + s.duration_s, 0) };
}

/** "91–105% FTP", "Under 56% FTP" (Z1), "151%+ FTP" (Z7), "93–97% FTP" (pct). */
export function formatPctTarget(target: PowerTarget): string {
  if (target.kind === "pct") {
    return target.min_pct === target.max_pct ? `${target.min_pct}% FTP` : `${target.min_pct}–${target.max_pct}% FTP`;
  }
  const upper = zoneUpperPct(target.zone);
  if (target.zone === 1 && upper !== null) return `Under ${upper}% FTP`;
  if (upper === null) return `${zoneLowerPct(target.zone)}%+ FTP`;
  return `${zoneLowerPct(target.zone)}–${upper - 1}% FTP`;
}

/** Watts at the FTP in use, or the % FTP range without one. */
export function powerText(target: PowerTarget, ftpW: number | null): string {
  return ftpW !== null && ftpW > 0 ? formatPowerTarget(target, ftpW) : formatPctTarget(target);
}

/** "85–95 rpm", or "90 rpm" for a single value. */
export function cadenceText(c: CadenceTarget): string {
  return c.min_rpm === c.max_rpm ? `${c.min_rpm} rpm` : `${c.min_rpm}–${c.max_rpm} rpm`;
}

/** The step's main target: power, else cadence, else the cue; "" when it has none. */
export function targetText(step: Pick<Step, "power" | "cadence" | "cue">, ftpW: number | null): string {
  if (step.power) return powerText(step.power, ftpW);
  if (step.cadence) return cadenceText(step.cadence);
  return step.cue ?? "";
}

/** "Z4 Threshold". */
export const zoneText = (zone: ZoneNumber): string => `Z${zone} ${zoneName(zone)}`;
