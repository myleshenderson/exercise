import type { Item, ItemInput, RidePlanDefinition } from "./types.js";

function text(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * A copy holding only the format's keys, with `name` and `cue` trimmed and empty strings
 * dropped. Keys whose value is undefined are left out.
 */
export function normalizeItem<T extends Item | ItemInput>(item: T): T {
  const out: Record<string, unknown> = { type: item.type };
  if ("id" in item && item.id !== undefined) out.id = item.id;
  if (item.type === "section") {
    out.duration_s = item.duration_s;
    const name = text(item.name);
    if (name !== undefined) out.name = name;
    const cue = text(item.cue);
    if (cue !== undefined) out.cue = cue;
    if (item.power) {
      out.power =
        item.power.kind === "zone"
          ? { kind: "zone", zone: item.power.zone }
          : { kind: "pct", min_pct: item.power.min_pct, max_pct: item.power.max_pct };
    }
    if (item.cadence) out.cadence = { min_rpm: item.cadence.min_rpm, max_rpm: item.cadence.max_rpm };
  } else {
    out.count = item.count;
    if (item.skip_last !== undefined) out.skip_last = item.skip_last;
    const name = text(item.name);
    if (name !== undefined) out.name = name;
    // A malformed repeat with no list becomes an empty one, which the validator reports.
    const children: (Item | ItemInput)[] = Array.isArray(item.items) ? item.items : [];
    out.items = children.map((child) => normalizeItem(child));
  }
  return out as T;
}

export function normalizeDefinition(def: RidePlanDefinition): RidePlanDefinition {
  return { format: 1, items: def.items.map((item) => normalizeItem(item)) };
}
