/**
 * Zod schemas for the ride plan format. They check shape only (types, kinds, required keys);
 * the numeric and structural rules live in `validateDefinition`, which reports them with
 * item ids and paths. The MCP tools reuse the input schemas as tool input shapes.
 */
import { z } from "zod";
import type {
  CadenceTarget,
  Item,
  ItemInput,
  PowerTarget,
  RidePlanDefinition,
  RidePlanDefinitionInput,
} from "./types.js";

export const powerTargetSchema: z.ZodType<PowerTarget> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("zone"), zone: z.literal([1, 2, 3, 4, 5, 6, 7]) }),
  z.object({ kind: z.literal("pct"), min_pct: z.number(), max_pct: z.number() }),
]);

export const cadenceTargetSchema: z.ZodType<CadenceTarget> = z.object({
  min_rpm: z.number(),
  max_rpm: z.number(),
});

const sectionFields = {
  type: z.literal("section"),
  duration_s: z.number(),
  name: z.string().optional(),
  cue: z.string().optional(),
  power: powerTargetSchema.optional(),
  cadence: cadenceTargetSchema.optional(),
};

const repeatFields = {
  type: z.literal("repeat"),
  count: z.number(),
  skip_last: z.number().optional(),
  name: z.string().optional(),
};

export const itemInputSchema: z.ZodType<ItemInput> = z.lazy(() =>
  z.union([
    z.object(sectionFields),
    z.object({ ...repeatFields, items: z.array(itemInputSchema) }),
  ]),
);

export const itemSchema: z.ZodType<Item> = z.lazy(() =>
  z.union([
    z.object({ ...sectionFields, id: z.string() }),
    z.object({ ...repeatFields, id: z.string(), items: z.array(itemSchema) }),
  ]),
);

export const ridePlanDefinitionInputSchema: z.ZodType<RidePlanDefinitionInput> = z.object({
  format: z.literal(1),
  items: z.array(itemInputSchema),
});

export const ridePlanDefinitionSchema: z.ZodType<RidePlanDefinition> = z.object({
  format: z.literal(1),
  items: z.array(itemSchema),
});
