/**
 * All-or-nothing edits: ops apply in order to a copy, the result is validated, and the caller
 * gets either the new definition or every error, never a partial result.
 */
import { z } from "zod";
import { assignItemIds, collectIds, defaultIdGenerator } from "./ids.js";
import { normalizeDefinition } from "./normalize.js";
import { cadenceTargetSchema, itemInputSchema, powerTargetSchema } from "./schemas.js";
import type {
  CadenceTarget,
  IdGenerator,
  Item,
  ItemInput,
  PowerTarget,
  Repeat,
  RidePlanDefinition,
  RidePlanError,
} from "./types.js";
import { validateDefinition } from "./validate.js";

export interface UpdateSet {
  duration_s?: number;
  name?: string;
  cue?: string;
  power?: PowerTarget | null;
  cadence?: CadenceTarget | null;
  count?: number;
  skip_last?: number;
}

export type EditOp =
  | { op: "update"; id: string; set: UpdateSet }
  | { op: "insert"; parent_id: string | null; index?: number; item: ItemInput }
  | { op: "move"; id: string; parent_id: string | null; index?: number }
  | { op: "remove"; id: string };

export const editOpSchema: z.ZodType<EditOp> = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("update"),
    id: z.string(),
    set: z.object({
      duration_s: z.number().optional(),
      name: z.string().optional(),
      cue: z.string().optional(),
      power: powerTargetSchema.nullable().optional(),
      cadence: cadenceTargetSchema.nullable().optional(),
      count: z.number().optional(),
      skip_last: z.number().optional(),
    }),
  }),
  z.object({
    op: z.literal("insert"),
    parent_id: z.string().nullable(),
    index: z.number().int().optional(),
    item: itemInputSchema,
  }),
  z.object({
    op: z.literal("move"),
    id: z.string(),
    parent_id: z.string().nullable(),
    index: z.number().int().optional(),
  }),
  z.object({ op: z.literal("remove"), id: z.string() }),
]);

export const editOpsSchema = z.array(editOpSchema);

export type EditResult = { ok: true; definition: RidePlanDefinition } | { ok: false; errors: RidePlanError[] };

const SECTION_ONLY = ["duration_s", "cue", "power", "cadence"] as const;
const REPEAT_ONLY = ["count", "skip_last"] as const;

interface Located {
  item: Item;
  siblings: Item[];
  index: number;
}

function locate(items: Item[], id: string): Located | null {
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (item.id === id) return { item, siblings: items, index };
    if (item.type === "repeat") {
      const found = locate(item.items, id);
      if (found) return found;
    }
  }
  return null;
}

function clampIndex(index: number | undefined, length: number): number {
  if (index === undefined || !Number.isFinite(index)) return length;
  return Math.min(Math.max(Math.trunc(index), 0), length);
}

/** Applies `ops` in order to a copy of `def`; returns the validated result or every error. */
export function applyEdits(
  def: RidePlanDefinition,
  ops: readonly EditOp[],
  gen: IdGenerator = defaultIdGenerator,
): EditResult {
  const draft = normalizeDefinition(def); // a deep copy; `def` is never touched
  const errors: RidePlanError[] = [];

  ops.forEach((op, i) => {
    const path = `ops[${i}]`;
    const fail = (message: string, id?: string) =>
      errors.push({ ...(id !== undefined ? { id } : {}), path, message });
    const unknown = (id: string) => fail(`no section or repeat with id ${id}`, id);

    // Resolves a parent id to the list it names (the top level for null), or reports why not.
    const parentList = (parentId: string | null): { list: Item[]; repeat: Repeat | null } | null => {
      if (parentId === null) return { list: draft.items, repeat: null };
      const found = locate(draft.items, parentId);
      if (!found) {
        unknown(parentId);
        return null;
      }
      if (found.item.type !== "repeat") {
        fail(`section ${parentId}: is not a repeat, so it cannot hold items`, parentId);
        return null;
      }
      return { list: found.item.items, repeat: found.item };
    };

    switch (op.op) {
      case "update": {
        const found = locate(draft.items, op.id);
        if (!found) return unknown(op.id);
        const { item } = found;
        const set = op.set as Record<string, unknown>;
        const given = Object.keys(set).filter((k) => set[k] !== undefined);
        const wrong =
          item.type === "section"
            ? given.filter((k) => (REPEAT_ONLY as readonly string[]).includes(k))
            : given.filter((k) => (SECTION_ONLY as readonly string[]).includes(k));
        if (wrong.length > 0) {
          const other = item.type === "section" ? "repeats" : "sections";
          return fail(`${item.type} ${item.id}: ${wrong.join(", ")} applies only to ${other}`, item.id);
        }
        const target = item as unknown as Record<string, unknown>;
        for (const key of given) {
          if (set[key] === null) delete target[key];
          else target[key] = typeof set[key] === "object" ? { ...(set[key] as object) } : set[key];
        }
        return;
      }
      case "insert": {
        const parent = parentList(op.parent_id);
        if (!parent) return;
        const taken = collectIds(draft.items);
        const item = assignItemIds(op.item, taken, gen);
        parent.list.splice(clampIndex(op.index, parent.list.length), 0, item);
        return;
      }
      case "move": {
        const found = locate(draft.items, op.id);
        if (!found) return unknown(op.id);
        if (op.parent_id !== null && found.item.type === "repeat") {
          if (op.parent_id === found.item.id || locate(found.item.items, op.parent_id)) {
            return fail(`repeat ${found.item.id}: cannot move a repeat into itself or one of its own items`, found.item.id);
          }
        }
        const parent = parentList(op.parent_id);
        if (!parent) return;
        found.siblings.splice(found.index, 1);
        parent.list.splice(clampIndex(op.index, parent.list.length), 0, found.item);
        return;
      }
      case "remove": {
        const found = locate(draft.items, op.id);
        if (!found) return unknown(op.id);
        found.siblings.splice(found.index, 1);
        return;
      }
      default: {
        const bad: { op?: unknown } = op;
        fail(`unknown op ${String(bad.op)}`);
      }
    }
  });

  if (errors.length > 0) return { ok: false, errors };
  const result = normalizeDefinition(draft); // trims names and cues set by updates
  const validation = validateDefinition(result);
  return validation.ok ? { ok: true, definition: result } : { ok: false, errors: validation.errors };
}
