import { describe, expect, it } from "vitest";
import { assignIds, collectIds, defaultIdGenerator } from "./ids.js";
import { EXAMPLE_RIDES, OVER_UNDERS } from "./examples.js";
import { counterGen } from "./testSupport.js";

describe("ids", () => {
  it("default generator gives s_/r_ plus 6 base36 characters", () => {
    for (let i = 0; i < 200; i++) {
      expect(defaultIdGenerator("section")).toMatch(/^s_[0-9a-z]{6}$/);
      expect(defaultIdGenerator("repeat")).toMatch(/^r_[0-9a-z]{6}$/);
    }
  });

  it("assigns an id to every item, depth first", () => {
    const def = assignIds(OVER_UNDERS.definition, counterGen());
    expect(def.items.map((i) => i.id)).toEqual(["s_000001", "r_000002", "s_000007"]);
    const outer = def.items[1];
    if (outer.type !== "repeat") throw new Error("expected repeat");
    expect(outer.items.map((i) => i.id)).toEqual(["r_000003", "s_000006"]);
  });

  it("gives unique ids with the default generator", () => {
    for (const ride of EXAMPLE_RIDES) {
      const def = assignIds(ride.definition);
      const ids: string[] = [];
      const walk = (items: typeof def.items) =>
        items.forEach((i) => {
          ids.push(i.id);
          if (i.type === "repeat") walk(i.items);
        });
      walk(def.items);
      expect(new Set(ids).size).toBe(ids.length);
      expect(collectIds(def.items).size).toBe(ids.length);
    }
  });

  it("retries on a collision", () => {
    const seq = ["s_aaaaaa", "s_aaaaaa", "s_bbbbbb"];
    const def = assignIds(
      { format: 1, items: [{ type: "section", duration_s: 1 }, { type: "section", duration_s: 2 }] },
      () => seq.shift()!,
    );
    expect(def.items.map((i) => i.id)).toEqual(["s_aaaaaa", "s_bbbbbb"]);
  });

  it("throws when the generator never stops colliding", () => {
    const input = { format: 1 as const, items: [{ type: "section" as const, duration_s: 1 }, { type: "section" as const, duration_s: 2 }] };
    expect(() => assignIds(input, () => "s_same00")).toThrow(/colliding/);
  });

  it("trims name and cue and drops empty strings", () => {
    const def = assignIds(
      { format: 1, items: [{ type: "section", duration_s: 1, name: "  Effort ", cue: "   " }] },
      counterGen(),
    );
    expect(def.items[0]).toEqual({ type: "section", id: "s_000001", duration_s: 1, name: "Effort" });
  });

  it("does not modify the input", () => {
    const before = JSON.stringify(OVER_UNDERS.definition);
    assignIds(OVER_UNDERS.definition, counterGen());
    expect(JSON.stringify(OVER_UNDERS.definition)).toBe(before);
  });
});
