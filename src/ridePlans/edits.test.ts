import { describe, expect, it } from "vitest";
import { applyEdits, editOpsSchema, type EditOp } from "./edits.js";
import { assignIds } from "./ids.js";
import { flatten, summarize } from "./flatten.js";
import { OVER_UNDERS, ZONE_4_INTERVALS } from "./examples.js";
import type { Item, Repeat, RidePlanDefinition } from "./types.js";
import { counterGen } from "./testSupport.js";

// Zone 4 ride ids with counterGen: s_000001..s_000005 warmups, r_000006 repeat,
// s_000007 Effort, s_000008 Rest, s_000009 Cooldown.
const zone4 = () => assignIds(ZONE_4_INTERVALS.definition, counterGen());
const EFFORT = "s_000007";
const REST = "s_000008";
const REPEAT = "r_000006";

function ok(def: RidePlanDefinition, ops: EditOp[], gen = counterGen()): RidePlanDefinition {
  const r = applyEdits(def, ops, gen);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.definition;
}
function errs(def: RidePlanDefinition, ops: EditOp[]) {
  const r = applyEdits(def, ops, counterGen());
  if (r.ok) throw new Error("expected errors");
  return r.errors;
}
const find = (items: Item[], id: string): Item | undefined => {
  for (const i of items) {
    if (i.id === id) return i;
    if (i.type === "repeat") {
      const f = find(i.items, id);
      if (f) return f;
    }
  }
  return undefined;
};

describe("applyEdits: update", () => {
  it("one update to the rest changes all six rests and the total", () => {
    const def = ok(zone4(), [{ op: "update", id: REST, set: { duration_s: 90 } }]);
    const rests = flatten(def).filter((s) => s.sectionId === REST);
    expect(rests).toHaveLength(6);
    expect(rests.every((s) => s.duration_s === 90)).toBe(true);
    // The issue text says 3540, but 6 rests × (120 − 90) s = 180 s off 3600 gives 3420.
    expect(summarize(def).total_s).toBe(3420);
  });

  it("keeps ids and leaves the input untouched", () => {
    const before = zone4();
    const snapshot = JSON.stringify(before);
    const after = ok(before, [{ op: "update", id: EFFORT, set: { name: "  Hard  ", cue: "Hold it" } }]);
    expect(JSON.stringify(before)).toBe(snapshot);
    expect(find(after.items, EFFORT)).toEqual({
      type: "section",
      id: EFFORT,
      duration_s: 300,
      name: "Hard",
      cue: "Hold it",
      power: { kind: "zone", zone: 4 },
    });
  });

  it("null removes power and cadence; an empty name removes the name", () => {
    const def = ok(zone4(), [
      { op: "update", id: EFFORT, set: { cadence: { min_rpm: 90, max_rpm: 100 } } },
      { op: "update", id: EFFORT, set: { power: null, name: "" } },
    ]);
    expect(find(def.items, EFFORT)).toEqual({ type: "section", id: EFFORT, duration_s: 300, cadence: { min_rpm: 90, max_rpm: 100 } });
    const def2 = ok(def, [{ op: "update", id: EFFORT, set: { cadence: null } }]);
    expect(find(def2.items, EFFORT)).toEqual({ type: "section", id: EFFORT, duration_s: 300 });
  });

  it("updates a repeat's count, skip_last and name", () => {
    const def = ok(zone4(), [{ op: "update", id: REPEAT, set: { count: 5, skip_last: 0, name: "Main set" } }]);
    const rep = find(def.items, REPEAT) as Repeat;
    expect([rep.count, rep.skip_last, rep.name]).toEqual([5, 0, "Main set"]);
    expect(flatten(def).filter((s) => s.sectionId === REST)).toHaveLength(5);
  });

  it("rejects a field of the wrong kind, naming the id", () => {
    expect(errs(zone4(), [{ op: "update", id: REST, set: { count: 3 } }])).toEqual([
      { id: REST, path: "ops[0]", message: `section ${REST}: count applies only to repeats` },
    ]);
    expect(errs(zone4(), [{ op: "update", id: REPEAT, set: { duration_s: 3, power: null } }])).toEqual([
      { id: REPEAT, path: "ops[0]", message: `repeat ${REPEAT}: duration_s, power applies only to sections` },
    ]);
  });

  it("reports validation errors in the result", () => {
    expect(errs(zone4(), [{ op: "update", id: REST, set: { duration_s: 0 } }])).toEqual([
      { id: REST, path: "items[5].items[1]", message: `section ${REST}: duration_s must be at least 1` },
    ]);
  });
});

describe("applyEdits: insert", () => {
  it("inserts at the top level, at the end by default, with fresh ids", () => {
    const gen = counterGen(); // s_000001..s_000005 collide with the plan and are retried
    const def = ok(zone4(), [{ op: "insert", parent_id: null, item: { type: "section", duration_s: 60, name: "Extra" } }], gen);
    const last = def.items[def.items.length - 1];
    expect(last.name).toBe("Extra");
    expect(last.id).toBe("s_000006");
    expect(summarize(def).total_s).toBe(3660);
  });

  it("inserts into a repeat at an index, clamped to the list", () => {
    const def = ok(zone4(), [
      { op: "insert", parent_id: REPEAT, index: 0, item: { type: "section", duration_s: 30, name: "Spin up" } },
      { op: "insert", parent_id: REPEAT, index: 99, item: { type: "section", duration_s: 30, name: "Tail" } },
      { op: "insert", parent_id: null, index: -5, item: { type: "section", duration_s: 30, name: "First" } },
    ]);
    const rep = find(def.items, REPEAT) as Repeat;
    expect(rep.items.map((i) => i.name)).toEqual(["Spin up", "Effort", "Rest", "Tail"]);
    expect(def.items[0].name).toBe("First");
  });

  it("assigns ids throughout an inserted repeat", () => {
    const def = ok(zone4(), [
      {
        op: "insert",
        parent_id: null,
        item: { type: "repeat", count: 2, items: [{ type: "section", duration_s: 10 }] },
      },
    ]);
    const rep = def.items[def.items.length - 1] as Repeat;
    expect(rep.id).toMatch(/^r_/);
    expect(rep.items[0].id).toMatch(/^s_/);
  });

  it("rejects an unknown parent and a section parent", () => {
    const item = { type: "section" as const, duration_s: 10 };
    expect(errs(zone4(), [{ op: "insert", parent_id: "x_123456", item }])).toEqual([
      { id: "x_123456", path: "ops[0]", message: "no section or repeat with id x_123456" },
    ]);
    expect(errs(zone4(), [{ op: "insert", parent_id: REST, item }])[0].message).toBe(
      `section ${REST}: is not a repeat, so it cannot hold items`,
    );
  });

  it("validates the inserted item", () => {
    const e = errs(zone4(), [{ op: "insert", parent_id: null, item: { type: "section", duration_s: 0 } }]);
    expect(e).toHaveLength(1);
    expect(e[0].message).toMatch(/duration_s must be at least 1/);
  });
});

describe("applyEdits: move", () => {
  it("moves a section within and across lists, keeping its id", () => {
    const def = ok(zone4(), [
      { op: "move", id: REST, parent_id: REPEAT, index: 0 },
      { op: "move", id: "s_000009", parent_id: REPEAT },
    ]);
    const rep = find(def.items, REPEAT) as Repeat;
    expect(rep.items.map((i) => i.id)).toEqual([REST, EFFORT, "s_000009"]);
    expect(def.items.map((i) => i.id)).toEqual(["s_000001", "s_000002", "s_000003", "s_000004", "s_000005", REPEAT]);
  });

  it("moves a repeat to the top level start", () => {
    const def = ok(zone4(), [{ op: "move", id: REPEAT, parent_id: null, index: 0 }]);
    expect(def.items[0].id).toBe(REPEAT);
  });

  it("rejects moving a repeat into itself or a descendant", () => {
    const ou = assignIds(OVER_UNDERS.definition, counterGen()); // r_000002 holds r_000003
    expect(errs(ou, [{ op: "move", id: "r_000002", parent_id: "r_000002" }])).toEqual([
      { id: "r_000002", path: "ops[0]", message: "repeat r_000002: cannot move a repeat into itself or one of its own items" },
    ]);
    expect(errs(ou, [{ op: "move", id: "r_000002", parent_id: "r_000003" }])[0].id).toBe("r_000002");
    // Moving the inner repeat out to the top level is fine.
    expect(ok(ou, [{ op: "move", id: "r_000003", parent_id: null }]).items).toHaveLength(4);
  });

  it("rejects an unknown id or target", () => {
    expect(errs(zone4(), [{ op: "move", id: "x_123456", parent_id: null }])[0].message).toBe(
      "no section or repeat with id x_123456",
    );
    expect(errs(zone4(), [{ op: "move", id: REST, parent_id: "x_654321" }])[0].message).toBe(
      "no section or repeat with id x_654321",
    );
  });

  it("is caught by the validator when it empties a repeat", () => {
    const def = ok(zone4(), [{ op: "update", id: REPEAT, set: { skip_last: 0 } }]);
    const e = errs(def, [
      { op: "move", id: REST, parent_id: null },
      { op: "move", id: EFFORT, parent_id: null },
    ]);
    expect(e.map((x) => x.message)).toEqual([`repeat ${REPEAT}: must have at least one item`]);
  });
});

describe("applyEdits: remove", () => {
  it("removes a section", () => {
    const def = ok(zone4(), [{ op: "remove", id: "s_000009" }]);
    expect(summarize(def).total_s).toBe(3480);
  });

  it("removes a repeat with its items", () => {
    const def = ok(zone4(), [{ op: "remove", id: REPEAT }]);
    expect(def.items).toHaveLength(6);
    expect(find(def.items, REST)).toBeUndefined();
  });

  it("removing the last item of a repeat or plan is an error", () => {
    const single = assignIds({ format: 1, items: [{ type: "section", duration_s: 10 }] }, counterGen());
    expect(errs(single, [{ op: "remove", id: "s_000001" }])).toEqual([
      { path: "items", message: "plan: must have at least one item" },
    ]);
    // Removing the rest leaves skip_last 1 with one item, which is also invalid.
    const e = errs(zone4(), [
      { op: "remove", id: REST },
      { op: "remove", id: EFFORT },
    ]);
    expect(e.map((x) => x.message)).toContain(`repeat ${REPEAT}: must have at least one item`);
  });

  it("rejects an unknown id", () => {
    expect(errs(zone4(), [{ op: "remove", id: "x_123456" }])).toEqual([
      { id: "x_123456", path: "ops[0]", message: "no section or repeat with id x_123456" },
    ]);
  });
});

describe("applyEdits: all or nothing", () => {
  it("returns every error and no definition when any op fails", () => {
    const before = zone4();
    const snapshot = JSON.stringify(before);
    const r = applyEdits(
      before,
      [
        { op: "update", id: REST, set: { duration_s: 90 } },
        { op: "remove", id: "x_000001" },
        { op: "update", id: EFFORT, set: { count: 2 } },
      ],
      counterGen(),
    );
    expect(r.ok).toBe(false);
    expect("definition" in r).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.path)).toEqual(["ops[1]", "ops[2]"]);
    expect(JSON.stringify(before)).toBe(snapshot);
  });

  it("returns every validation error after all ops apply", () => {
    const e = errs(zone4(), [
      { op: "update", id: REST, set: { duration_s: 0 } },
      { op: "update", id: EFFORT, set: { duration_s: 1.5 } },
    ]);
    expect(e.map((x) => x.id)).toEqual([EFFORT, REST]);
  });

  it("applies ops in order (later ops see earlier ones)", () => {
    const def = ok(zone4(), [
      { op: "insert", parent_id: REPEAT, item: { type: "section", duration_s: 10, name: "New" } },
      { op: "update", id: REST, set: { name: "Easy" } },
      { op: "update", id: REPEAT, set: { skip_last: 2 } },
    ]);
    const names = flatten(def).map((s) => s.name);
    expect(names.slice(-3)).toEqual(["New", "Effort", "Cooldown"]);
  });
});

describe("editOpsSchema", () => {
  it("parses every op", () => {
    const ops = [
      { op: "update", id: REST, set: { duration_s: 90, power: null } },
      { op: "insert", parent_id: null, index: 2, item: { type: "repeat", count: 2, items: [{ type: "section", duration_s: 5 }] } },
      { op: "move", id: REST, parent_id: REPEAT },
      { op: "remove", id: REST },
    ];
    expect(editOpsSchema.safeParse(ops).success).toBe(true);
  });

  it("rejects malformed ops", () => {
    expect(editOpsSchema.safeParse([{ op: "rename", id: "x" }]).success).toBe(false);
    expect(editOpsSchema.safeParse([{ op: "insert", item: { type: "section", duration_s: 5 } }]).success).toBe(false);
    expect(editOpsSchema.safeParse([{ op: "update", id: "x", set: { power: { kind: "zone", zone: 8 } } }]).success).toBe(false);
  });
});
