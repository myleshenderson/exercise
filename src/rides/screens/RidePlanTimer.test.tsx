import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { createMockDataLayer } from "../../data/mock";
import type { DataLayer } from "../../data/DataLayer";
import { formatPowerTarget } from "../../ridePlans";
import { readSavedTimer, saveTimer } from "../../ridePlans/timer";
import type { RidePlanVersion } from "../../types";
import { RideDbProvider } from "../RideDb";
import { FIXTURE_FTP_W, RIDE_PLAN_FIXTURE_IDS, buildRidePlanFixtures, createRideFixtureDb } from "../testing/fixtures";
import RidePlanTimer from "./RidePlanTimer";

const NOW = new Date("2026-12-24T17:00:00.000Z");

function renderTimer(db: DataLayer, planId: string) {
  return render(
    <RideDbProvider db={db}>
      <MemoryRouter initialEntries={[`/plans/${planId}`]}>
        <Routes>
          <Route path="/plans/:planId" element={<RidePlanTimer />} />
        </Routes>
      </MemoryRouter>
    </RideDbProvider>,
  );
}

const ready = () => waitFor(() => expect(document.querySelector('[data-ready="ride-plan-timer"]')).not.toBeNull());
const text = (id: string) => screen.getByTestId(id).textContent;

beforeEach(() => localStorage.clear());

test("zone 4 intervals: the first step's label and watts at the fixture FTP, and the ride total", async () => {
  renderTimer(createRideFixtureDb(NOW), RIDE_PLAN_FIXTURE_IDS.zone4);
  await ready();
  expect(text("step-label")).toBe("Warmup: easy");
  expect(text("target")).toBe(formatPowerTarget({ kind: "zone", zone: 1 }, FIXTURE_FTP_W));
  expect(text("target")).toBe("Under 140 W");
  expect(text("section-left")).toBe("2:00");
  expect(text("ride-left")).toBe("1:00:00");
  expect(text("next")).toBe("Next: Warmup: settle in 140–189 W 5:00");
  expect(screen.getByText("Z1 Active recovery")).toBeInTheDocument();
  expect(document.querySelector('[data-ready="ride-plan-timer"]')).toHaveAttribute("data-zone", "1");
  expect(screen.getByRole("img", { name: "Zone profile" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument();
  // jsdom has no Screen Wake Lock API.
  expect(screen.getByTestId("wake-lock-status")).toHaveTextContent("Screen may sleep");
});

test("recovery spin (cadence only) shows 85–95 rpm on a neutral background", async () => {
  renderTimer(createRideFixtureDb(NOW), RIDE_PLAN_FIXTURE_IDS.recovery);
  await ready();
  expect(text("target")).toBe("85–95 rpm");
  expect(screen.getByText("No power target")).toBeInTheDocument();
  expect(document.querySelector('[data-ready="ride-plan-timer"]')).toHaveAttribute("data-zone", "none");
  expect(text("ride-left")).toBe("20:00");
});

test("long endurance shows hours: 3:00:00", async () => {
  renderTimer(createRideFixtureDb(NOW), RIDE_PLAN_FIXTURE_IDS.longEndurance);
  await ready();
  expect(text("ride-left")).toBe("3:00:00");
  expect(text("section-left")).toBe("50:00");
});

test("start, then skip, shows step 2 and saves the run with its version", async () => {
  renderTimer(createRideFixtureDb(NOW), RIDE_PLAN_FIXTURE_IDS.zone4);
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  expect(text("step-label")).toBe("Warmup: settle in");
  expect(text("target")).toBe("140–189 W");
  expect(screen.getByText(/Step 2 of/)).toBeInTheDocument();
  expect(readSavedTimer(RIDE_PLAN_FIXTURE_IDS.zone4)).toMatchObject({ version: 1, state: { status: "running" } });
});

test("reset asks for confirmation", async () => {
  renderTimer(createRideFixtureDb(NOW), RIDE_PLAN_FIXTURE_IDS.zone4);
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  fireEvent.click(screen.getByRole("button", { name: "Reset" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(text("step-label")).toBe("Warmup: settle in");
  fireEvent.click(screen.getByRole("button", { name: "Reset" }));
  fireEvent.click(screen.getByRole("button", { name: "Yes, reset" }));
  expect(text("step-label")).toBe("Warmup: easy");
  expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument();
  expect(readSavedTimer(RIDE_PLAN_FIXTURE_IDS.zone4)).toBeNull();
});

test("with no FTP, % targets appear with a link to Settings", async () => {
  renderTimer(createMockDataLayer({ ridePlans: buildRidePlanFixtures(NOW) }), RIDE_PLAN_FIXTURE_IDS.zone4);
  await ready();
  expect(text("target")).toBe("Under 56% FTP");
  expect(text("next")).toBe("Next: Warmup: settle in 56–75% FTP 5:00");
  expect(screen.getByRole("link", { name: "Set it in Settings" })).toHaveAttribute("href", "/settings");
});

describe("version pinning", () => {
  const [base] = buildRidePlanFixtures(NOW);
  const v1: RidePlanVersion = {
    ...base,
    planId: "plan-pin",
    definition: { format: 1, items: [{ type: "section", id: "s_1", name: "Old warmup", duration_s: 600, power: { kind: "zone", zone: 2 } }] },
  };
  const v2: RidePlanVersion = {
    ...v1,
    version: 2,
    change: "edit",
    definition: { format: 1, items: [{ type: "section", id: "s_1", name: "New warmup", duration_s: 300, power: { kind: "zone", zone: 3 } }] },
  };
  const db = () => createMockDataLayer({ ridePlans: [v1, v2] });

  test("a stored run on v1 with head v2 loads v1", async () => {
    saveTimer("plan-pin", 1, { status: "paused", anchorMs: null, pausedElapsedMs: 60_000 });
    renderTimer(db(), "plan-pin");
    await ready();
    expect(text("step-label")).toBe("Old warmup");
    expect(text("section-left")).toBe("9:00");
    expect(screen.getByTestId("pinned-version")).toHaveTextContent("Running version 1");
    expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument();

    // A reset drops the pin: the head is what starts next.
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, reset" }));
    expect(text("step-label")).toBe("New warmup");
    expect(screen.queryByTestId("pinned-version")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(readSavedTimer("plan-pin")).toMatchObject({ version: 2, state: { status: "running" } });
  });

  test("a finished run on v1 starts again on the head", async () => {
    saveTimer("plan-pin", 1, { status: "finished", anchorMs: null, pausedElapsedMs: 600_000 });
    renderTimer(db(), "plan-pin");
    await ready();
    expect(text("step-label")).toBe("Ride complete");
    fireEvent.click(screen.getByRole("button", { name: "Start again" }));
    await waitFor(() => expect(text("step-label")).toBe("New warmup"));
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(readSavedTimer("plan-pin")).toMatchObject({ version: 2, state: { status: "running" } });
  });

  test("without a stored run the head loads", async () => {
    renderTimer(db(), "plan-pin");
    await ready();
    expect(text("step-label")).toBe("New warmup");
  });
});

test("an invalid plan shows an error card", async () => {
  const [base] = buildRidePlanFixtures(NOW);
  const bad: RidePlanVersion = { ...base, planId: "plan-bad", definition: { format: 1, items: [{ type: "section", id: "s_1" }] } };
  renderTimer(createMockDataLayer({ ridePlans: [bad] }), "plan-bad");
  await ready();
  expect(screen.getByRole("alert")).toHaveTextContent("can't be run");
});

test("an unknown plan shows not found", async () => {
  renderTimer(createMockDataLayer(), "nope");
  await ready();
  expect(screen.getByRole("heading", { name: "Ride plan not found" })).toBeInTheDocument();
});

describe("ride days (AI-900): finishing with ?day saves the ride to the day", () => {
  const [base] = buildRidePlanFixtures(NOW);
  const one = (name: string) => ({ format: 1, items: [{ type: "section", id: "s_1", name, duration_s: 300, power: { kind: "zone", zone: 2 } }] });
  const v1: RidePlanVersion = { ...base, planId: "plan-day", name: "Day ride", definition: one("Old") };
  const v2: RidePlanVersion = { ...v1, version: 2, change: "edit", definition: one("New") };
  const dayDb = () => createMockDataLayer({ ridePlans: [v1, v2] });
  const pad = (n: number) => String(n).padStart(2, "0");
  const d = new Date();
  const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  function renderAt(db: DataLayer, url: string) {
    return render(
      <RideDbProvider db={db}>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/plans/:planId" element={<RidePlanTimer />} />
          </Routes>
        </MemoryRouter>
      </RideDbProvider>,
    );
  }

  const finish = () => {
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  };

  test("saves once, with the head version and today's local date, then links home", async () => {
    const db = dayDb();
    const spy = vi.spyOn(db, "completeRideSession");
    renderAt(db, "/plans/plan-day?day=leg-day");
    await ready();
    finish();
    expect(text("step-label")).toBe("Ride complete");
    await waitFor(() => expect(screen.getByTestId("ride-saved")).toHaveTextContent("Saved to Leg Day"));
    expect(screen.getByRole("link", { name: "Home" })).toHaveAttribute("href", "/");
    await new Promise((r) => setTimeout(r, 600)); // a few timer ticks: no second save
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ workoutDayId: "leg-day", ridePlanId: "plan-day", ridePlanVersion: 2, date: today });
    const session = await db.getSessionForDayAndDate("leg-day", today);
    expect(session).toMatchObject({ ridePlanId: "plan-day", ridePlanVersion: 2 });
    expect(session?.completedAt).not.toBeNull();
  });

  test("without ?day nothing is saved", async () => {
    const db = dayDb();
    const spy = vi.spyOn(db, "completeRideSession");
    renderAt(db, "/plans/plan-day");
    await ready();
    finish();
    expect(text("step-label")).toBe("Ride complete");
    await new Promise((r) => setTimeout(r, 50));
    expect(spy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("ride-saved")).toBeNull();
  });

  test("a pinned v1 run that ran out while away saves version 1, the version ridden", async () => {
    saveTimer("plan-day", 1, { status: "running", anchorMs: Date.now() - 3_600_000, pausedElapsedMs: null });
    const db = dayDb();
    const spy = vi.spyOn(db, "completeRideSession");
    renderAt(db, "/plans/plan-day?day=leg-day");
    await ready();
    await waitFor(() => expect(screen.getByTestId("ride-saved")).toBeInTheDocument());
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ ridePlanVersion: 1 }));
  });

  test("a run already finished when the screen opens is not saved on its own, but offers Save to the day", async () => {
    saveTimer("plan-day", 2, { status: "finished", anchorMs: null, pausedElapsedMs: 300_000 });
    const db = dayDb();
    const spy = vi.spyOn(db, "completeRideSession");
    renderAt(db, "/plans/plan-day?day=leg-day");
    await ready();
    expect(text("step-label")).toBe("Ride complete");
    await new Promise((r) => setTimeout(r, 50));
    expect(spy).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Save to Leg Day" }));
    await waitFor(() => expect(screen.getByTestId("ride-saved")).toHaveTextContent("Saved to Leg Day"));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ ridePlanVersion: 2 }));
  });

  test("a failed save shows the error and Retry saves", async () => {
    const db = dayDb();
    const spy = vi.spyOn(db, "completeRideSession").mockRejectedValueOnce(new Error("network down"));
    renderAt(db, "/plans/plan-day?day=leg-day");
    await ready();
    finish();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("network down"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByTestId("ride-saved")).toHaveTextContent("Saved to Leg Day"));
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
