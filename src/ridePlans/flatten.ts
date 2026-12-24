import type { CadenceTarget, Item, PowerTarget, RidePlanDefinition, ZoneNumber } from "./types.js";
import { targetZone, zoneName } from "./watts.js";

export interface RepeatPathEntry {
  repeatId: string;
  /** 1-based. */
  iteration: number;
  count: number;
}

export interface Step {
  sectionId: string;
  /** 0-based position in the flattened ride. */
  index: number;
  start_s: number;
  duration_s: number;
  /** The section's name, or its generated label without the occurrence suffix. */
  name: string;
  /** What the timer shows, e.g. "Effort 3 of 7". */
  label: string;
  cue?: string;
  power?: PowerTarget;
  cadence?: CadenceTarget;
  /** The repeats this step sits in, outermost first. */
  repeatPath: RepeatPathEntry[];
}

function baseLabel(section: Extract<Item, { type: "section" }>): string {
  if (section.name) return section.name;
  const p = section.power;
  if (p?.kind === "zone") return zoneName(p.zone);
  if (p?.kind === "pct") return `${p.min_pct}–${p.max_pct}% FTP`;
  return section.cadence ? "Cadence" : "Section";
}

/**
 * Expands the repeats into the timed steps of the ride, in order. On a repeat's final
 * iteration (when `count > 1`) its last `skip_last` items are left out. Expects a valid plan.
 */
export function flatten(def: RidePlanDefinition): Step[] {
  const steps: Step[] = [];
  let clock = 0;
  const walk = (items: readonly Item[], path: RepeatPathEntry[]) => {
    for (const item of items) {
      if (item.type === "section") {
        const name = baseLabel(item);
        const step: Step = {
          sectionId: item.id,
          index: steps.length,
          start_s: clock,
          duration_s: item.duration_s,
          name,
          label: name,
          repeatPath: path.map((e) => ({ ...e })),
        };
        if (item.cue !== undefined) step.cue = item.cue;
        if (item.power !== undefined) step.power = { ...item.power };
        if (item.cadence !== undefined) step.cadence = { ...item.cadence };
        steps.push(step);
        clock += item.duration_s;
        continue;
      }
      for (let it = 1; it <= item.count; it++) {
        const last = it === item.count && item.count > 1;
        const body = last ? item.items.slice(0, item.items.length - (item.skip_last ?? 0)) : item.items;
        walk(body, [...path, { repeatId: item.id, iteration: it, count: item.count }]);
      }
    }
  };
  walk(def.items, []);

  const totals = new Map<string, number>();
  for (const s of steps) totals.set(s.sectionId, (totals.get(s.sectionId) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const s of steps) {
    const n = totals.get(s.sectionId)!;
    if (n < 2) continue;
    const i = (seen.get(s.sectionId) ?? 0) + 1;
    seen.set(s.sectionId, i);
    s.label = `${s.name} ${i} of ${n}`;
  }
  return steps;
}

export type ZoneKey = "1" | "2" | "3" | "4" | "5" | "6" | "7" | "none";

export interface RidePlanSummary {
  total_s: number;
  step_count: number;
  time_in_zone_s: Record<ZoneKey, number>;
}

/** Total time, step count and time in each zone (pct targets count toward their midpoint's zone). */
export function summarize(def: RidePlanDefinition): RidePlanSummary {
  const time_in_zone_s: Record<ZoneKey, number> = { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0, "6": 0, "7": 0, none: 0 };
  let total_s = 0;
  const steps = flatten(def);
  for (const s of steps) {
    total_s += s.duration_s;
    const key: ZoneKey = s.power ? (String(targetZone(s.power) as ZoneNumber) as ZoneKey) : "none";
    time_in_zone_s[key] += s.duration_s;
  }
  return { total_s, step_count: steps.length, time_in_zone_s };
}
