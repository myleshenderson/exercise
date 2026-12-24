import { render, screen } from "@testing-library/react";
import { flatten, type RidePlanDefinition } from "../../ridePlans";
import { INK } from "../charts/palette";
import { PLAN_ZONE_COLORS, ZoneProfileStrip } from "./ZoneProfileStrip";

const DEF: RidePlanDefinition = {
  format: 1,
  items: [
    { type: "section", id: "a", duration_s: 300, power: { kind: "zone", zone: 2 } },
    { type: "section", id: "b", duration_s: 100, power: { kind: "pct", min_pct: 103, max_pct: 107 } },
    { type: "section", id: "c", duration_s: 600, cadence: { min_rpm: 85, max_rpm: 95 } },
  ],
};

test("one bar per step: width by duration, height and colour by zone, grey and low with no power", () => {
  render(<ZoneProfileStrip steps={flatten(DEF)} />);
  const rects = [...screen.getByRole("img", { name: "Zone profile" }).querySelectorAll("rect")];
  expect(rects.map((r) => Number(r.getAttribute("width")))).toEqual([300, 100, 600]);
  expect(rects.map((r) => Number(r.getAttribute("x")))).toEqual([0, 300, 400]);
  const h = rects.map((r) => Number(r.getAttribute("height")));
  expect(h[0]).toBeCloseTo((2 / 7) * 100);
  expect(h[1]).toBeCloseTo((4 / 7) * 100); // the 105 % midpoint is Z4 (91–106)
  expect(h[2]).toBeLessThan(100 / 7);
  expect(rects.map((r) => r.getAttribute("fill"))).toEqual([PLAN_ZONE_COLORS[1], PLAN_ZONE_COLORS[3], INK.neutral]);
  expect(screen.queryByTestId("zone-profile-marker")).toBeNull();
});

test("progress draws a marker at that share of the width", () => {
  render(<ZoneProfileStrip steps={flatten(DEF)} progress={0.25} />);
  expect(screen.getByTestId("zone-profile-marker")).toHaveAttribute("x1", "250");
});

test("seven zone colours, distinct", () => {
  expect(new Set(PLAN_ZONE_COLORS).size).toBe(7);
});
