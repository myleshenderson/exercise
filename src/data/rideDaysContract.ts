/**
 * Test-only: ride days (AI-898) written once and run over the backends that
 * hold state in a test, the mock (`mock.rideDays.test.ts`) and Starkeep over
 * the fake row API (`starkeep.rideDays.test.ts`). Supabase has no stateful
 * fake with RLS, so `supabase.rideDays.test.ts` pins its requests instead.
 *
 * `open` returns a fresh, empty DataLayer. Every call is preceded by a one
 * second tick of the (faked) clock, so rows written by different calls never
 * share a created_at.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { dayNotFound, ridePlanInUse, ridePlanNotFound, type DataLayer } from "./DataLayer";

const def = { blocks: [{ kind: "steady", minutes: 10, zone: 2 }] };
const ex = (name: string) => ({ name, cue: "", defaultSets: 3, defaultRepLow: 8, defaultRepHigh: 12 });
const DATE = "2026-12-24";

export function describeRideDaysContract(label: string, open: () => DataLayer | Promise<DataLayer>): void {
  let clock = Date.parse("2026-12-24T10:00:00.000Z");
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    clock = Date.parse("2026-12-24T10:00:00.000Z");
    vi.setSystemTime(clock);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function setup(): Promise<DataLayer> {
    const inner = await open();
    return Object.fromEntries(
      Object.entries(inner).map(([name, fn]) => [
        name,
        (...args: unknown[]) => {
          vi.setSystemTime((clock += 1000));
          return (fn as (...a: unknown[]) => unknown)(...args);
        },
      ]),
    ) as unknown as DataLayer;
  }

  /** A program of `names`, in order, plus a ride plan with two versions. */
  async function program(db: DataLayer, names: string[]) {
    const p = await db.createProgram("Base");
    const days = [];
    for (const n of names) {
      const d = await db.createDay(n);
      await db.addDayToProgram(d.id, p.id);
      days.push(d);
    }
    const v1 = await db.createRidePlan({ name: "Zone 4", definition: def, change: "create" });
    await db.addRidePlanVersion({ planId: v1.planId, expectedVersion: 1, name: "Zone 4", definition: def, change: "edit" });
    return { days, planId: v1.planId };
  }

  const available = async (db: DataLayer) => (await db.getWorkoutDays()).filter((d) => d.isAvailable).map((d) => d.name);

  describe(`ride days (${label})`, () => {
    test("setDayRidePlan sets and clears a day's ride plan; new days have none", async () => {
      const db = await setup();
      const { days, planId } = await program(db, ["Full Body", "Ride"]);
      expect((await db.getWorkoutDays()).map((d) => d.ridePlanId)).toEqual([null, null]);
      await db.setDayRidePlan(days[1].id, planId);
      expect((await db.getWorkoutDays()).map((d) => [d.name, d.ridePlanId])).toEqual([
        ["Full Body", null],
        ["Ride", planId],
      ]);
      await db.setDayRidePlan(days[1].id, null);
      expect((await db.getWorkoutDays()).map((d) => d.ridePlanId)).toEqual([null, null]);
    });

    test("setDayRidePlan refuses a missing or deleted plan and a missing or deleted day", async () => {
      const db = await setup();
      const { days, planId } = await program(db, ["Ride", "Gone"]);
      await expect(db.setDayRidePlan(days[0].id, "no-such-plan")).rejects.toThrow(ridePlanNotFound("no-such-plan").message);
      await expect(db.setDayRidePlan("no-such-day", planId)).rejects.toThrow(dayNotFound("no-such-day").message);
      await expect(db.setDayRidePlan("no-such-day", null)).rejects.toThrow(dayNotFound("no-such-day").message);
      await db.deleteDay(days[1].id);
      await expect(db.setDayRidePlan(days[1].id, planId)).rejects.toThrow(dayNotFound(days[1].id).message);
      await db.deleteRidePlan(planId);
      await expect(db.setDayRidePlan(days[0].id, planId)).rejects.toThrow(ridePlanNotFound(planId).message);
      expect((await db.getWorkoutDays()).map((d) => d.ridePlanId)).toEqual([null]);
    });

    test("deleteRidePlan refuses while a live day runs the plan; a deleted day or a cleared one does not block it", async () => {
      const db = await setup();
      const { days, planId } = await program(db, ["Ride", "Old Ride"]);
      await db.setDayRidePlan(days[0].id, planId);
      await db.setDayRidePlan(days[1].id, planId);
      await db.deleteDay(days[1].id);
      await expect(db.deleteRidePlan(planId)).rejects.toThrow(ridePlanInUse(planId, "Ride").message);
      expect(ridePlanInUse(planId, "Ride").message).toBe(
        `Ride plan ${planId} is used by day "Ride"; clear it with set_day_ride_plan first`,
      );
      expect(await db.getRidePlan(planId)).not.toBeNull();
      await db.setDayRidePlan(days[0].id, null);
      await db.deleteRidePlan(planId);
      expect(await db.getRidePlan(planId)).toBeNull();
    });

    test("completeRideSession completes a ride day: the program moves on with no sets logged", async () => {
      const db = await setup();
      const { days, planId } = await program(db, ["Ride", "Full Body"]);
      await db.setDayRidePlan(days[0].id, planId);
      expect(await available(db)).toEqual(["Ride"]);

      const s = await db.completeRideSession({ workoutDayId: days[0].id, ridePlanId: planId, ridePlanVersion: 1, date: DATE });
      expect(s).toEqual({
        id: s.id,
        workoutDayId: days[0].id,
        performedOn: DATE,
        exercises: [],
        ridePlanId: planId,
        ridePlanVersion: 1,
        completedAt: expect.any(String),
      });
      expect(Number.isNaN(Date.parse(s.completedAt!))).toBe(false);
      expect(await db.getSession(s.id)).toEqual(s);
      expect(await available(db)).toEqual(["Full Body"]);
    });

    test("completeRideSession is idempotent: a second call for the day and date returns the same session", async () => {
      const db = await setup();
      const { days, planId } = await program(db, ["Ride"]);
      const input = { workoutDayId: days[0].id, ridePlanId: planId, ridePlanVersion: 2, date: DATE };
      const first = await db.completeRideSession(input);
      const second = await db.completeRideSession(input);
      expect(second).toEqual(first);
      expect((await db.listSessions()).map((x) => x.id)).toEqual([first.id]);
      // Another version ridden that day replaces the ride and its finish time on the same session.
      const other = await db.completeRideSession({ ...input, ridePlanVersion: 1 });
      expect(other).toMatchObject({ id: first.id, ridePlanVersion: 1 });
      expect(other.completedAt! > first.completedAt!).toBe(true);
    });

    test("completeRideSession reuses the day's session on that date, keeping its sets", async () => {
      const db = await setup();
      const { days, planId } = await program(db, ["Both"]);
      const started = await db.startSession(days[0].id, DATE);
      const e = await db.createExercise(ex("Squat"));
      await db.logExercise(started.id, e.id, [{ setNumber: 1, weight: 100, reps: 5 }]);
      const s = await db.completeRideSession({ workoutDayId: days[0].id, ridePlanId: planId, ridePlanVersion: 2, date: DATE });
      expect(s.id).toBe(started.id);
      expect(s.exercises).toEqual([{ exerciseId: e.id, sets: [{ setNumber: 1, weight: 100, reps: 5 }] }]);
      expect(s).toMatchObject({ ridePlanId: planId, ridePlanVersion: 2 });
      // Another date is another session.
      const next = await db.completeRideSession({ workoutDayId: days[0].id, ridePlanId: planId, ridePlanVersion: 2, date: "2026-12-25" });
      expect(next.id).not.toBe(started.id);
      expect((await db.listSessions()).length).toBe(2);
    });

    test("completeRideSession with no day records a day-less ride, once per plan and date", async () => {
      const db = await setup();
      const { planId } = await program(db, []);
      const input = { workoutDayId: null, ridePlanId: planId, ridePlanVersion: 1, date: DATE };
      const first = await db.completeRideSession(input);
      expect(first).toMatchObject({ workoutDayId: null, performedOn: DATE, ridePlanId: planId, ridePlanVersion: 1 });
      expect(await db.completeRideSession(input)).toEqual(first);
      // A blank strength session on the same date is not taken over.
      const blank = await db.startSession(null, DATE);
      expect((await db.completeRideSession(input)).id).toBe(first.id);
      expect((await db.getSession(blank.id))!.ridePlanId).toBeNull();
    });

    test("completeRideSession refuses a missing version, a deleted plan, a missing day and a bad date", async () => {
      const db = await setup();
      const { days, planId } = await program(db, ["Ride"]);
      const base = { workoutDayId: days[0].id, ridePlanId: planId, ridePlanVersion: 1, date: DATE };
      await expect(db.completeRideSession({ ...base, ridePlanVersion: 3 })).rejects.toThrow(ridePlanNotFound(planId).message);
      await expect(db.completeRideSession({ ...base, ridePlanId: "nope" })).rejects.toThrow(ridePlanNotFound("nope").message);
      await expect(db.completeRideSession({ ...base, workoutDayId: "no-such-day" })).rejects.toThrow(dayNotFound("no-such-day").message);
      await expect(db.completeRideSession({ ...base, date: "24/12/2026" })).rejects.toThrow(RangeError);
      await expect(db.completeRideSession({ ...base, ridePlanVersion: 0 })).rejects.toThrow(RangeError);
      await db.deleteRidePlan(planId);
      await expect(db.completeRideSession(base)).rejects.toThrow(ridePlanNotFound(planId).message);
      expect(await db.listSessions()).toEqual([]);
    });

    test("completion rule: a day is done with sets, or with completedAt; an empty session is neither", async () => {
      const db = await setup();
      const { days, planId } = await program(db, ["A", "B", "C", "D"]);
      const [a, b, c] = days;
      // Neither: an empty session leaves A the next day.
      await db.startSession(a.id, DATE);
      expect(await available(db)).toEqual(["A"]);
      // Sets only.
      const s = await db.startSession(a.id, "2026-12-25");
      const e = await db.createExercise(ex("Squat"));
      await db.logExercise(s.id, e.id, [{ setNumber: 1, weight: 1, reps: 1 }]);
      expect(await available(db)).toEqual(["B"]);
      // completedAt only.
      await db.completeRideSession({ workoutDayId: b.id, ridePlanId: planId, ridePlanVersion: 1, date: DATE });
      expect(await available(db)).toEqual(["C"]);
      // Both.
      const both = await db.completeRideSession({ workoutDayId: c.id, ridePlanId: planId, ridePlanVersion: 1, date: DATE });
      await db.logExercise(both.id, e.id, [{ setNumber: 1, weight: 1, reps: 1 }]);
      expect(await available(db)).toEqual(["D"]);
    });
  });
}
