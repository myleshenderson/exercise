import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { createMockDataLayer } from "../../data/mock";
import type { DataLayer } from "../../data/DataLayer";
import { RideDbProvider } from "../RideDb";
import { RIDE_PLAN_FIXTURE_IDS, buildRidePlanFixtures } from "../testing/fixtures";
import RidePlans from "./RidePlans";

const NOW = new Date("2026-12-24T17:00:00.000Z");

function renderLibrary(db: DataLayer) {
  return render(
    <RideDbProvider db={db}>
      <MemoryRouter initialEntries={["/plans"]}>
        <RidePlans />
      </MemoryRouter>
    </RideDbProvider>,
  );
}

const ready = () => waitFor(() => expect(document.querySelector('[data-ready="ride-plans"]')).not.toBeNull());

test("lists the seeded plans, newest first, with total time, a zone strip and a link to the timer", async () => {
  renderLibrary(createMockDataLayer({ ridePlans: buildRidePlanFixtures(NOW) }));
  await ready();
  const cards = [...document.querySelectorAll<HTMLElement>("[data-plan-id]")];
  expect(cards.map((c) => c.dataset.planId)).toEqual([
    RIDE_PLAN_FIXTURE_IDS.zone4,
    RIDE_PLAN_FIXTURE_IDS.recovery,
    RIDE_PLAN_FIXTURE_IDS.overUnders,
    RIDE_PLAN_FIXTURE_IDS.longEndurance,
  ]);
  const expected: [string, string][] = [
    ["Zone 4 intervals", "1:00:00"],
    ["Recovery spin", "20:00"],
    ["Over-unders", "1:00:00"],
    ["Long endurance", "3:00:00"],
  ];
  cards.forEach((card, i) => {
    expect(within(card).getByText(expected[i][0])).toBeInTheDocument();
    expect(within(card).getByText(expected[i][1])).toBeInTheDocument();
    expect(within(card).getByRole("img", { name: `${expected[i][0]} zone profile` })).toBeInTheDocument();
  });
  expect(cards[0]).toHaveAttribute("href", `/plans/${RIDE_PLAN_FIXTURE_IDS.zone4}`);
});

test("with no plans, says they are created through the exercise MCP", async () => {
  renderLibrary(createMockDataLayer());
  await ready();
  expect(screen.getByText(/created and edited through the exercise MCP/)).toBeInTheDocument();
  expect(document.querySelectorAll("[data-plan-id]")).toHaveLength(0);
});

test("an invalid stored plan is listed without a strip", async () => {
  const [good] = buildRidePlanFixtures(NOW);
  const bad = { ...good, planId: "plan-bad", name: "Broken", definition: { format: 1, items: [{ type: "section", id: "s_1", duration_s: -5 }] } };
  renderLibrary(createMockDataLayer({ ridePlans: [good, bad] }));
  await ready();
  const card = document.querySelector<HTMLElement>('[data-plan-id="plan-bad"]')!;
  expect(within(card).getByText("Invalid plan")).toBeInTheDocument();
  expect(within(card).queryByRole("img")).toBeNull();
});
