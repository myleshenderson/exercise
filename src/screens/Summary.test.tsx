import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import Summary from "./Summary";
import { db } from "../data";
import { buildRidePlanFixtures } from "../rides/testing/fixtures";

test("shows the day name, logged exercises, and total volume", async () => {
  render(
    <MemoryRouter initialEntries={["/session/seed-leg/summary"]}>
      <Routes>
        <Route path="/session/:id/summary" element={<Summary />} />
      </Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getByText("Leg Day complete ✓")).toBeInTheDocument());
  expect(screen.getByText("Leg Press")).toBeInTheDocument();
  expect(screen.getByText(/Total volume:/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /done/i })).toBeInTheDocument();
});

test("Done returns home when there is no origin state", async () => {
  render(
    <MemoryRouter initialEntries={["/session/seed-leg/summary"]}>
      <Routes>
        <Route path="/session/:id/summary" element={<Summary />} />
        <Route path="/" element={<div>Home screen</div>} />
      </Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getByText("Leg Day complete ✓")).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /done/i }));
  await waitFor(() => expect(screen.getByText("Home screen")).toBeInTheDocument());
});

test("Done returns to the origin screen when arrived with a 'from' location state", async () => {
  render(
    <MemoryRouter initialEntries={[{ pathname: "/session/seed-leg/summary", state: { from: "/workouts" } }]}>
      <Routes>
        <Route path="/session/:id/summary" element={<Summary />} />
        <Route path="/workouts" element={<div>Workouts screen</div>} />
      </Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getByText("Leg Day complete ✓")).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /done/i }));
  await waitFor(() => expect(screen.getByText("Workouts screen")).toBeInTheDocument());
});

describe("ride sessions (AI-900)", () => {
  async function rideSession(withSets: boolean) {
    const [fixture] = buildRidePlanFixtures();
    const plan = await db.createRidePlan({ name: "Summary Ride", definition: fixture.definition, change: "create" });
    await db.addRidePlanVersion({ planId: plan.planId, expectedVersion: 1, name: "Summary Ride", definition: fixture.definition, change: "edit" });
    const day = await db.createDay(withSets ? "Mixed Day" : "Ride Day");
    const date = withSets ? "2026-08-02" : "2026-08-01";
    if (withSets) {
      const s = await db.startSession(day.id, date);
      await db.logExercise(s.id, "leg-press", [{ setNumber: 1, weight: 100, reps: 10 }]);
    }
    return db.completeRideSession({ workoutDayId: day.id, ridePlanId: plan.planId, ridePlanVersion: 2, date });
  }

  function renderSummary(id: string) {
    render(
      <MemoryRouter initialEntries={[`/session/${id}/summary`]}>
        <Routes>
          <Route path="/session/:id/summary" element={<Summary />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  test("a ride-only session shows the ride and version, not 'No exercises logged'", async () => {
    const session = await rideSession(false);
    renderSummary(session.id);
    await waitFor(() => expect(screen.getByText("Ride: Summary Ride (v2) completed")).toBeInTheDocument());
    expect(screen.getByText("Ride Day complete ✓")).toBeInTheDocument();
    expect(screen.queryByText("No exercises logged.")).not.toBeInTheDocument();
  });

  test("a session with sets and a finished ride shows both", async () => {
    const session = await rideSession(true);
    renderSummary(session.id);
    await waitFor(() => expect(screen.getByText("Ride: Summary Ride (v2) completed")).toBeInTheDocument());
    expect(screen.getByText("Leg Press")).toBeInTheDocument();
    expect(screen.getByText(/Total volume:/)).toBeInTheDocument();
  });
});
