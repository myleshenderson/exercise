import { describe, expect, it } from "vitest";
import { validateDefinition } from "./validate.js";
import type { Item, RidePlanDefinition } from "./types.js";
import { EXAMPLE_RIDES } from "./examples.js";
import { assignIds } from "./ids.js";
import { counterGen } from "./testSupport.js";

const sec = (id: string, extra: Partial<Extract<Item, { type: "section" }>> = {}): Item => ({
  type: "section",
  id,
  duration_s: 60,
  ...extra,
});
const plan = (...items: Item[]): RidePlanDefinition => ({ format: 1, items });

function messages(def: RidePlanDefinition): string[] {
  const r = validateDefinition(def);
  return r.ok ? [] : r.errors.map((e) => e.message);
}

describe("validateDefinition", () => {
  it("accepts every example ride, as input and with ids", () => {
    for (const ride of EXAMPLE_RIDES) {
      expect(validateDefinition(ride.definition)).toEqual({ ok: true });
      expect(validateDefinition(assignIds(ride.definition, counterGen()))).toEqual({ ok: true });
    }
  });

  it("names the item id and path in each error", () => {
    const r = validateDefinition(plan(sec("s_aaaaaa"), sec("s_ab12cd", { duration_s: 0 })));
    expect(r).toEqual({
      ok: false,
      errors: [{ id: "s_ab12cd", path: "items[1]", message: "section s_ab12cd: duration_s must be at least 1" }],
    });
  });

  it("uses the path when an item has no id", () => {
    const r = validateDefinition({
      format: 1,
      items: [{ type: "repeat", count: 2, items: [{ type: "section", duration_s: 1.5 }] }],
    });
    expect(r).toEqual({
      ok: false,
      errors: [{ path: "items[0].items[0]", message: "section items[0].items[0]: duration_s must be a whole number of seconds" }],
    });
  });

  it("checks duration_s bounds", () => {
    expect(messages(plan(sec("s_1", { duration_s: 86_400 })))).toEqual([]);
    expect(messages(plan(sec("s_1", { duration_s: 86_401 })))).toEqual(["section s_1: duration_s must be at most 86400"]);
  });

  it("checks count and skip_last", () => {
    const rep = (count: number, skip_last?: number, n = 2): Item => ({
      type: "repeat",
      id: "r_1",
      count,
      ...(skip_last !== undefined ? { skip_last } : {}),
      items: Array.from({ length: n }, (_, i) => sec(`s_${i}`)),
    });
    expect(messages(plan(rep(100, 1)))).toEqual([]);
    expect(messages(plan(rep(0)))).toEqual(["repeat r_1: count must be at least 1"]);
    expect(messages(plan(rep(101)))).toEqual(["repeat r_1: count must be at most 100"]);
    expect(messages(plan(rep(2.5)))).toEqual(["repeat r_1: count must be a whole number"]);
    expect(messages(plan(rep(3, 2)))).toEqual([
      "repeat r_1: skip_last must be at most 1 (one less than the number of items)",
    ]);
    expect(messages(plan(rep(3, -1)))).toEqual(["repeat r_1: skip_last must be a whole number, 0 or more"]);
    expect(messages(plan(rep(1, 1)))).toEqual(["repeat r_1: skip_last must be 0 when count is 1"]);
    expect(messages(plan(rep(1, 0)))).toEqual([]);
  });

  it("requires at least one item in a plan and in a repeat", () => {
    expect(messages(plan())).toEqual(["plan: must have at least one item"]);
    expect(messages(plan({ type: "repeat", id: "r_1", count: 2, items: [] }))).toEqual([
      "repeat r_1: must have at least one item",
    ]);
  });

  it("allows 5 nested repeats but not 6", () => {
    const nest = (depth: number): Item =>
      depth === 0 ? sec("s_leaf", { duration_s: 1 }) : { type: "repeat", id: `r_${depth}`, count: 1, items: [nest(depth - 1)] };
    expect(messages(plan(nest(5)))).toEqual([]);
    expect(messages(plan(nest(6)))).toEqual(["repeat r_1: repeats may nest at most 5 deep"]);
  });

  it("limits the flattened ride to 10 000 steps and 24 h", () => {
    const many = (count: number, inner: number): Item => ({
      type: "repeat",
      id: "r_a",
      count,
      items: [{ type: "repeat", id: "r_b", count: inner, items: [sec("s_1", { duration_s: 1 })] }],
    });
    expect(messages(plan(many(100, 100)))).toEqual([]);
    expect(messages(plan(many(100, 100), sec("s_2", { duration_s: 1 })))).toEqual([
      "plan: the ride has 10001 steps; at most 10000 are allowed",
    ]);
    expect(messages(plan(sec("s_1", { duration_s: 86_400 }), sec("s_2", { duration_s: 1 })))).toEqual([
      "plan: the ride lasts 86401 s; at most 86400 s (24 h) is allowed",
    ]);
  });

  it("counts skip_last toward the step and time limits", () => {
    const r: Item = {
      type: "repeat",
      id: "r_1",
      count: 2,
      skip_last: 1,
      items: [sec("s_1", { duration_s: 43_199 }), sec("s_2", { duration_s: 2 })],
    };
    expect(messages(plan(r))).toEqual([]); // 86 400 s; 86 402 s without skip_last
  });

  it("checks pct targets", () => {
    const p = (min_pct: number, max_pct: number) => plan(sec("s_1", { power: { kind: "pct", min_pct, max_pct } }));
    expect(messages(p(0, 300))).toEqual([]);
    expect(messages(p(93.5, 97.5))).toEqual([]);
    expect(messages(p(-1, 50))).toEqual(["section s_1: power min_pct must be at least 0"]);
    expect(messages(p(50, 301))).toEqual(["section s_1: power max_pct must be at most 300"]);
    expect(messages(p(97, 93))).toEqual(["section s_1: power min_pct must not be above max_pct"]);
    expect(messages(p(93.25, 97))).toEqual(["section s_1: power min_pct and max_pct may have at most one decimal place"]);
  });

  it("checks zone targets", () => {
    const def = plan(sec("s_1", { power: { kind: "zone", zone: 8 as never } }));
    expect(messages(def)).toEqual(["section s_1: power zone must be 1 to 7"]);
  });

  it("checks cadence", () => {
    const c = (min_rpm: number, max_rpm: number) => plan(sec("s_1", { cadence: { min_rpm, max_rpm } }));
    expect(messages(c(20, 200))).toEqual([]);
    expect(messages(c(19, 90))).toEqual(["section s_1: cadence min_rpm must be at least 20"]);
    expect(messages(c(90, 201))).toEqual(["section s_1: cadence max_rpm must be at most 200"]);
    expect(messages(c(95, 85))).toEqual(["section s_1: cadence min_rpm must not be above max_rpm"]);
    expect(messages(c(85.5, 95))).toEqual(["section s_1: cadence min_rpm and max_rpm must be whole numbers"]);
  });

  it("checks name and cue length after trimming", () => {
    expect(messages(plan(sec("s_1", { name: `  ${"a".repeat(60)}  `, cue: "c".repeat(200) })))).toEqual([]);
    expect(messages(plan(sec("s_1", { name: "a".repeat(61), cue: "c".repeat(201) })))).toEqual([
      "section s_1: name must be at most 60 characters",
      "section s_1: cue must be at most 200 characters",
    ]);
  });

  it("requires unique ids", () => {
    const r = validateDefinition(plan(sec("s_1"), { type: "repeat", id: "r_1", count: 2, items: [sec("s_1")] }));
    expect(r).toEqual({
      ok: false,
      errors: [{ id: "s_1", path: "items[1].items[0]", message: "section s_1: id s_1 is used more than once" }],
    });
  });

  it("reports every error at once", () => {
    const r = validateDefinition(plan(sec("s_1", { duration_s: 0 }), sec("s_2", { duration_s: 0 })));
    expect(r.ok ? 0 : r.errors.length).toBe(2);
  });
});
