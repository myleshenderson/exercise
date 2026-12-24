import { describe, expect, it } from "vitest";
import { itemInputSchema, ridePlanDefinitionInputSchema, ridePlanDefinitionSchema } from "./schemas.js";
import { EXAMPLE_RIDES } from "./examples.js";
import { assignIds } from "./ids.js";
import { counterGen } from "./testSupport.js";
import * as api from "./index.js";

describe("schemas", () => {
  it("accept the example rides as input and, with ids, as full definitions", () => {
    for (const ride of EXAMPLE_RIDES) {
      expect(ridePlanDefinitionInputSchema.parse(ride.definition)).toEqual(ride.definition);
      const full = assignIds(ride.definition, counterGen());
      expect(ridePlanDefinitionSchema.parse(full)).toEqual(full);
    }
  });

  it("require ids in a full definition", () => {
    expect(ridePlanDefinitionSchema.safeParse(EXAMPLE_RIDES[0].definition).success).toBe(false);
  });

  it("reject wrong shapes", () => {
    expect(itemInputSchema.safeParse({ type: "section" }).success).toBe(false);
    expect(itemInputSchema.safeParse({ type: "lap", duration_s: 1 }).success).toBe(false);
    expect(itemInputSchema.safeParse({ type: "section", duration_s: 1, power: { kind: "watts", w: 200 } }).success).toBe(false);
    expect(ridePlanDefinitionInputSchema.safeParse({ format: 2, items: [] }).success).toBe(false);
  });

  it("index re-exports the public API", () => {
    for (const name of ["validateDefinition", "assignIds", "flatten", "summarize", "resolvePower", "formatPowerTarget", "applyEdits", "editOpSchema", "itemInputSchema", "ridePlanDefinitionSchema", "ridePlanDefinitionInputSchema", "EXAMPLE_RIDES"]) {
      expect(api).toHaveProperty(name);
    }
  });
});
