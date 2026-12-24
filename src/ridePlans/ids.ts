import type { IdGenerator, Item, ItemInput, RidePlanDefinition, RidePlanDefinitionInput } from "./types.js";
import { normalizeItem } from "./normalize.js";

const ID_SPACE = 36 ** 6;
const MAX_ATTEMPTS = 1000;

/** `s_` or `r_` plus 6 lowercase base36 characters, from `crypto.randomUUID()`. */
export const defaultIdGenerator: IdGenerator = (kind) => {
  const hex = globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const suffix = (parseInt(hex, 16) % ID_SPACE).toString(36).padStart(6, "0");
  return `${kind === "section" ? "s" : "r"}_${suffix}`;
};

/** Every id in a list of items, depth first. */
export function collectIds(items: readonly Item[], into: Set<string> = new Set()): Set<string> {
  for (const item of items) {
    into.add(item.id);
    if (item.type === "repeat") collectIds(item.items, into);
  }
  return into;
}

function freshId(kind: "section" | "repeat", taken: Set<string>, gen: IdGenerator): string {
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const id = gen(kind);
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
  throw new Error(`ride plan id generator gave ${MAX_ATTEMPTS} colliding ids in a row`);
}

/** Gives an input item (and its children) ids not in `taken`, which it extends. Normalizes text. */
export function assignItemIds(input: ItemInput, taken: Set<string>, gen: IdGenerator = defaultIdGenerator): Item {
  const item = normalizeItem(input);
  if (item.type === "section") return { ...item, id: freshId("section", taken, gen) };
  const id = freshId("repeat", taken, gen);
  const { items, ...rest } = item;
  return { ...rest, id, items: items.map((child) => assignItemIds(child, taken, gen)) };
}

/** Turns an input definition into a full one with an id on every item, unique within the plan. */
export function assignIds(input: RidePlanDefinitionInput, gen: IdGenerator = defaultIdGenerator): RidePlanDefinition {
  const taken = new Set<string>();
  return { format: 1, items: input.items.map((item) => assignItemIds(item, taken, gen)) };
}
