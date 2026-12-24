import { LIMITS } from "./limits.js";
import type {
  Item,
  ItemInput,
  RidePlanDefinition,
  RidePlanDefinitionInput,
  RidePlanError,
  ValidationResult,
} from "./types.js";

type AnyItem = Item | ItemInput;

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const oneDecimal = (v: number) => Math.abs(v * 10 - Math.round(v * 10)) < 1e-9;

function idOf(item: AnyItem): string | undefined {
  return "id" in item && typeof item.id === "string" ? item.id : undefined;
}

/** Flattened step count and total seconds, computed without expanding the repeats. */
export function measure(items: readonly AnyItem[]): { steps: number; total_s: number } {
  let steps = 0;
  let total_s = 0;
  for (const item of items) {
    if (item.type === "section") {
      steps += 1;
      total_s += item.duration_s;
      continue;
    }
    const body = measure(item.items);
    steps += body.steps * item.count;
    total_s += body.total_s * item.count;
    const skip = item.count > 1 ? (item.skip_last ?? 0) : 0;
    if (skip > 0) {
      const skipped = measure(item.items.slice(item.items.length - skip));
      steps -= skipped.steps;
      total_s -= skipped.total_s;
    }
  }
  return { steps, total_s };
}

/**
 * Checks every rule of the format and returns every error. Accepts a full definition or an
 * input one (id checks are skipped for items without ids).
 */
export function validateDefinition(def: RidePlanDefinition | RidePlanDefinitionInput): ValidationResult {
  const errors: RidePlanError[] = [];
  const seen = new Set<string>();

  if (!def || typeof def !== "object") {
    return { ok: false, errors: [{ path: "", message: "plan: must be an object" }] };
  }
  if (def.format !== 1) errors.push({ path: "format", message: "plan: format must be 1" });
  if (!Array.isArray(def.items)) {
    errors.push({ path: "items", message: "plan: items must be a list" });
    return { ok: false, errors };
  }
  if (def.items.length === 0) errors.push({ path: "items", message: "plan: must have at least one item" });

  const checkText = (push: (m: string) => void, field: "name" | "cue", value: unknown, max: number) => {
    if (value === undefined) return;
    if (typeof value !== "string") return push(`${field} must be text`);
    if (value.trim().length > max) push(`${field} must be at most ${max} characters`);
  };

  const walk = (items: readonly AnyItem[], basePath: string, depth: number) => {
    items.forEach((item, i) => {
      const path = `${basePath}[${i}]`;
      if (!item || typeof item !== "object" || (item.type !== "section" && item.type !== "repeat")) {
        errors.push({ path, message: `${path}: type must be "section" or "repeat"` });
        return;
      }
      const id = idOf(item);
      const who = `${item.type} ${id ?? path}`;
      const push = (message: string) =>
        errors.push({ ...(id !== undefined ? { id } : {}), path, message: `${who}: ${message}` });

      if ("id" in item) {
        if (typeof item.id !== "string" || item.id === "") push("id must be a non-empty string");
        else if (seen.has(item.id)) push(`id ${item.id} is used more than once`);
        else seen.add(item.id);
      }
      checkText(push, "name", item.name, LIMITS.maxNameLength);

      if (item.type === "section") {
        const d = item.duration_s;
        if (!isInt(d)) push("duration_s must be a whole number of seconds");
        else if (d < LIMITS.minDurationS) push(`duration_s must be at least ${LIMITS.minDurationS}`);
        else if (d > LIMITS.maxDurationS) push(`duration_s must be at most ${LIMITS.maxDurationS}`);
        checkText(push, "cue", item.cue, LIMITS.maxCueLength);

        const p = item.power;
        if (p !== undefined) {
          if (!p || typeof p !== "object") push("power must be a zone or pct target");
          else if (p.kind === "zone") {
            if (!isInt(p.zone) || p.zone < 1 || p.zone > 7) push("power zone must be 1 to 7");
          } else if (p.kind === "pct") {
            const { min_pct: lo, max_pct: hi } = p;
            if (!isNum(lo) || !isNum(hi)) push("power min_pct and max_pct must be numbers");
            else {
              if (!oneDecimal(lo) || !oneDecimal(hi)) push("power min_pct and max_pct may have at most one decimal place");
              if (lo < 0) push("power min_pct must be at least 0");
              if (hi > LIMITS.maxPct) push(`power max_pct must be at most ${LIMITS.maxPct}`);
              if (lo > hi) push("power min_pct must not be above max_pct");
            }
          } else push('power kind must be "zone" or "pct"');
        }

        const c = item.cadence;
        if (c !== undefined) {
          if (!c || typeof c !== "object" || !isInt(c.min_rpm) || !isInt(c.max_rpm)) {
            push("cadence min_rpm and max_rpm must be whole numbers");
          } else {
            if (c.min_rpm < LIMITS.minRpm) push(`cadence min_rpm must be at least ${LIMITS.minRpm}`);
            if (c.max_rpm > LIMITS.maxRpm) push(`cadence max_rpm must be at most ${LIMITS.maxRpm}`);
            if (c.min_rpm > c.max_rpm) push("cadence min_rpm must not be above max_rpm");
          }
        }
        return;
      }

      // repeat
      if (depth + 1 > LIMITS.maxRepeatDepth) push(`repeats may nest at most ${LIMITS.maxRepeatDepth} deep`);
      const n = item.count;
      if (!isInt(n)) push("count must be a whole number");
      else if (n < LIMITS.minCount) push(`count must be at least ${LIMITS.minCount}`);
      else if (n > LIMITS.maxCount) push(`count must be at most ${LIMITS.maxCount}`);
      const children = Array.isArray(item.items) ? item.items : null;
      if (!children) push("items must be a list");
      else if (children.length === 0) push("must have at least one item");

      const skip = item.skip_last;
      if (skip !== undefined) {
        if (!isInt(skip) || skip < 0) push("skip_last must be a whole number, 0 or more");
        else if (isInt(n) && n === 1 && skip !== 0) push("skip_last must be 0 when count is 1");
        else if (children && children.length > 0 && skip > children.length - 1) {
          push(`skip_last must be at most ${children.length - 1} (one less than the number of items)`);
        }
      }
      if (children) walk(children, `${path}.items`, depth + 1);
    });
  };
  walk(def.items, "items", 0);

  // Totals are only meaningful (and cheap to compute) once every item is well formed.
  if (errors.length === 0) {
    const { steps, total_s } = measure(def.items);
    if (steps > LIMITS.maxSteps) {
      errors.push({ path: "items", message: `plan: the ride has ${steps} steps; at most ${LIMITS.maxSteps} are allowed` });
    }
    if (total_s > LIMITS.maxTotalS) {
      errors.push({ path: "items", message: `plan: the ride lasts ${total_s} s; at most ${LIMITS.maxTotalS} s (24 h) is allowed` });
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
