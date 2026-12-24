import { describe, expect, it } from "vitest";
import { flatten, summarize } from "./flatten.js";
import { assignIds } from "./ids.js";
import { LONG_ENDURANCE, OVER_UNDERS, RECOVERY_SPIN, ZONE_4_INTERVALS } from "./examples.js";
import type { RidePlanDefinition, RidePlanDefinitionInput } from "./types.js";
import { counterGen } from "./testSupport.js";

const build = (input: RidePlanDefinitionInput): RidePlanDefinition => assignIds(input, counterGen());

describe("flatten", () => {
  it("expands the zone 4 ride: 7 efforts, 6 rests, steps back to back", () => {
    const steps = flatten(build(ZONE_4_INTERVALS.definition));
    expect(steps).toHaveLength(5 + 7 + 6 + 1);
    expect(steps.filter((s) => s.name === "Effort")).toHaveLength(7);
    expect(steps.filter((s) => s.name === "Rest")).toHaveLength(6);
    steps.forEach((s, i) => {
      expect(s.index).toBe(i);
      if (i > 0) expect(s.start_s).toBe(steps[i - 1].start_s + steps[i - 1].duration_s);
    });
    const last = steps[steps.length - 1];
    expect(last.start_s + last.duration_s).toBe(3600);
    // The final effort is followed straight by the cooldown (skip_last drops the 7th rest).
    expect(steps.slice(-2).map((s) => s.label)).toEqual(["Effort 7 of 7", "Cooldown"]);
  });

  it("labels repeated sections with their occurrence", () => {
    const labels = flatten(build(ZONE_4_INTERVALS.definition)).map((s) => s.label);
    expect(labels).toContain("Effort 3 of 7");
    expect(labels).toContain("Rest 2 of 6");
    expect(labels).not.toContain("Rest 7 of 7");
    expect(labels[0]).toBe("Warmup: easy");
  });

  it("records the repeat path, outermost first, 1-based", () => {
    const def = build(OVER_UNDERS.definition);
    const steps = flatten(def);
    const outer = def.items[1];
    if (outer.type !== "repeat") throw new Error("expected repeat");
    const inner = outer.items[0];
    const lastOver = steps.filter((s) => s.name === "Over").pop()!;
    expect(lastOver.label).toBe("Over 9 of 9");
    expect(lastOver.repeatPath).toEqual([
      { repeatId: outer.id, iteration: 3, count: 3 },
      { repeatId: inner.id, iteration: 3, count: 3 },
    ]);
    expect(steps[0].repeatPath).toEqual([]);
    expect(steps.filter((s) => s.name === "Recover").map((s) => s.label)).toEqual([
      "Recover 1 of 3",
      "Recover 2 of 3",
      "Recover 3 of 3",
    ]);
  });

  it("applies skip_last only on the final iteration of a nested repeat", () => {
    const def = build({
      format: 1,
      items: [
        {
          type: "repeat",
          count: 2,
          items: [
            {
              type: "repeat",
              count: 2,
              skip_last: 1,
              items: [
                { type: "section", name: "A", duration_s: 10 },
                { type: "section", name: "B", duration_s: 5 },
              ],
            },
          ],
        },
      ],
    });
    expect(flatten(def).map((s) => s.name)).toEqual(["A", "B", "A", "A", "B", "A"]);
  });

  it("ignores skip_last 0 and count 1", () => {
    const def = build({
      format: 1,
      items: [{ type: "repeat", count: 1, skip_last: 0, items: [{ type: "section", duration_s: 10 }, { type: "section", duration_s: 5 }] }],
    });
    expect(flatten(def)).toHaveLength(2);
  });

  it("builds labels from the target when a section has no name", () => {
    const def = build({
      format: 1,
      items: [
        { type: "section", duration_s: 1, power: { kind: "zone", zone: 4 } },
        { type: "section", duration_s: 1, power: { kind: "pct", min_pct: 93, max_pct: 97 } },
        { type: "section", duration_s: 1, cadence: { min_rpm: 85, max_rpm: 95 } },
        { type: "section", duration_s: 1 },
        { type: "repeat", count: 2, items: [{ type: "section", duration_s: 1, power: { kind: "zone", zone: 1 } }] },
      ],
    });
    expect(flatten(def).map((s) => s.label)).toEqual([
      "Threshold",
      "93–97% FTP",
      "Cadence",
      "Section",
      "Active recovery 1 of 2",
      "Active recovery 2 of 2",
    ]);
  });

  it("copies cue, power and cadence onto the step", () => {
    const def = build({
      format: 1,
      items: [{ type: "section", duration_s: 60, cue: "Stay seated", power: { kind: "zone", zone: 2 }, cadence: { min_rpm: 85, max_rpm: 95 } }],
    });
    expect(flatten(def)[0]).toEqual({
      sectionId: "s_000001",
      index: 0,
      start_s: 0,
      duration_s: 60,
      name: "Endurance",
      label: "Endurance",
      cue: "Stay seated",
      power: { kind: "zone", zone: 2 },
      cadence: { min_rpm: 85, max_rpm: 95 },
      repeatPath: [],
    });
  });
});

describe("summarize", () => {
  it("zone 4 intervals: 3600 s, 35:00 in Z4", () => {
    const s = summarize(build(ZONE_4_INTERVALS.definition));
    expect(s.total_s).toBe(3600);
    expect(s.step_count).toBe(19);
    expect(s.time_in_zone_s).toEqual({ "1": 120 + 60 + 6 * 120 + 120, "2": 360, "3": 120, "4": 2100, "5": 0, "6": 0, "7": 0, none: 0 });
  });

  it("recovery spin: 1200 s with no power target", () => {
    const s = summarize(build(RECOVERY_SPIN.definition));
    expect(s.total_s).toBe(1200);
    expect(s.step_count).toBe(1);
    expect(s.time_in_zone_s.none).toBe(1200);
  });

  it("over-unders: pct targets count toward their midpoint's zone", () => {
    const s = summarize(build(OVER_UNDERS.definition));
    expect(s.total_s).toBe(3600);
    // Under 93–97 (mid 95) is Z4; Over 103–107 (mid 105) is Z4 too (Z5 starts at 106).
    expect(s.time_in_zone_s["4"]).toBe(9 * 180);
    expect(s.time_in_zone_s["1"]).toBe(3 * 300 + 480);
    expect(s.time_in_zone_s["2"]).toBe(600);
  });

  it("long endurance: 10 800 s", () => {
    const s = summarize(build(LONG_ENDURANCE.definition));
    expect(s.total_s).toBe(10_800);
    expect(s.time_in_zone_s["2"]).toBe(9000);
    expect(s.time_in_zone_s["3"]).toBe(1800);
  });
});
