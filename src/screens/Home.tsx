import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { db } from "../data";
import { sessionCompletesDay } from "../data/DataLayer";
import type { RidePlanVersion, Session, WorkoutDay } from "../types";
import { formatSessionDate, localDateString } from "../lib/date";
import ThisWeekStrip from "../rides/ThisWeekStrip";
import { ZoneProfileStrip } from "../rides/components";
import { parsePlan } from "../rides/components/ridePlanText";
import { fetchRidePlans } from "./ridePlanLookup";

// Local, not UTC (AI-900): the ride timer saves a finished ride under the local date.
const today = () => localDateString();

export default function Home() {
  const [days, setDays] = useState<WorkoutDay[]>([]);
  const [lastByDay, setLastByDay] = useState<Record<string, string | null>>({});
  const [sessionForDate, setSessionForDate] = useState<Record<string, Session | null>>({});
  const [date, setDate] = useState(today());
  const [expandedPrograms, setExpandedPrograms] = useState<Record<string, boolean>>({});
  // AI-900: each ride day's plan (its head), keyed by plan id; null when the plan is gone, absent while loading or after a failed read.
  const [ridePlans, setRidePlans] = useState<Record<string, RidePlanVersion | null>>({});
  const navigate = useNavigate();

  useEffect(() => {
    (async () => {
      const ds = await db.getWorkoutDays();
      setDays(ds);
      const rideRefs = ds.flatMap((d) => (d.ridePlanId ? [{ planId: d.ridePlanId }] : []));
      if (rideRefs.length > 0) setRidePlans(await fetchRidePlans(db, rideRefs));
      const map: Record<string, string | null> = {};
      for (const d of ds) {
        const last = await db.getLastSessionForDay(d.id);
        map[d.id] = last ? last.performedOn : null;
      }
      setLastByDay(map);
    })();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setSessionForDate({});
    (async () => {
      const entries = await Promise.all(
        days.map(async (d) => [d.id, await db.getSessionForDayAndDate(d.id, date)] as const),
      );
      if (cancelled) return;
      setSessionForDate(Object.fromEntries(entries));
    })();
    return () => {
      cancelled = true;
    };
  }, [days, date]);

  async function start(dayId: string) {
    const existing = await db.getSessionForDayAndDate(dayId, date);
    const session = existing ?? (await db.startSession(dayId, date));
    navigate(`/session/${session.id}`);
  }

  function dayStatus(d: WorkoutDay) {
    const existing = sessionForDate[d.id];
    const loggedCount = existing?.exercises.length ?? 0;
    const rideDone = !!existing && existing.completedAt !== null && existing.ridePlanId !== null;

    let cardClass = "rounded-xl border p-4 text-left";
    let activeClass = "active:bg-gray-100";
    let subtitleClass = "text-sm text-gray-500";
    let subtitle = lastByDay[d.id] ? `Last done ${formatSessionDate(lastByDay[d.id]!)}` : "Not done yet";
    let indicator: ReactNode = null;

    if (existing && sessionCompletesDay(existing)) {
      // Done: sets logged, a finished ride (completedAt), or both (AI-900).
      cardClass = "rounded-xl border border-green-200 bg-green-50 p-4 text-left";
      activeClass = "active:bg-green-100";
      subtitleClass = "text-sm text-green-800";
      const logged = `${loggedCount} exercise${loggedCount === 1 ? "" : "s"} logged`;
      subtitle =
        loggedCount > 0 && rideDone
          ? `Resume · ${logged} · ride completed`
          : loggedCount > 0
            ? `Resume · ${logged}`
            : rideDone
              ? "Ride completed"
              : "Completed";
      indicator = (
        <span aria-label={loggedCount > 0 ? "logged" : "completed"} className="shrink-0 text-green-600">
          ✓
        </span>
      );
    } else if (existing) {
      cardClass = "rounded-xl border border-blue-200 bg-blue-50 p-4 text-left";
      activeClass = "active:bg-blue-100";
      subtitleClass = "text-sm text-blue-800";
      subtitle = "In progress — resume";
      indicator = (
        <span aria-label="in progress" className="shrink-0 text-blue-600">
          ●
        </span>
      );
    }
    return { cardClass, activeClass, subtitleClass, subtitle, indicator };
  }

  function dayCard(d: WorkoutDay) {
    const { cardClass, activeClass, subtitleClass, subtitle, indicator } = dayStatus(d);
    const heading = (
      <>
        <span className="flex items-center gap-2">
          <span className="block flex-1 text-lg font-semibold">{d.name}</span>
          {indicator}
        </span>
        <span className={`block ${subtitleClass}`}>{subtitle}</span>
      </>
    );

    if (!d.ridePlanId) {
      return (
        <button key={d.id} onClick={() => start(d.id)} className={`w-full ${cardClass} ${activeClass}`}>
          {heading}
        </button>
      );
    }

    // A ride day (AI-900): the card shows the ride, and Start runs the ride timer for this day. A
    // day that also has exercises keeps Start for them and adds "Start ride".
    const plan = ridePlans[d.ridePlanId];
    const parsed = plan ? parsePlan(plan.definition) : null;
    const hasExercises = d.exerciseIds.length > 0;
    const rideHref = `/plans/${encodeURIComponent(d.ridePlanId)}?day=${encodeURIComponent(d.id)}`;
    const startClass = "rounded-lg bg-black px-4 py-2 text-center text-sm font-semibold text-white";
    return (
      <div key={d.id} className={`w-full space-y-2 ${cardClass}`} data-testid={`ride-day-${d.id}`}>
        {heading}
        <div className="text-sm font-medium text-gray-800">
          {plan === null ? "Ride plan deleted" : plan ? `Ride: ${plan.name}` : "Ride"}
        </div>
        {parsed?.ok && <ZoneProfileStrip steps={parsed.steps} className="h-6 w-full" label={`Zone profile of ${plan!.name}`} />}
        <div className="flex gap-2">
          {hasExercises && (
            <button type="button" onClick={() => start(d.id)} className={startClass}>
              Start
            </button>
          )}
          {/* Not loaded yet, or the read failed: still offer the ride; the timer reports a missing plan. */}
          {plan !== null && (
            <Link to={rideHref} className={startClass}>
              {hasExercises ? "Start ride" : "Start"}
            </Link>
          )}
        </div>
      </div>
    );
  }

  const untracked = days.filter((d) => d.programId === null);
  const programGroups = new Map<string, { name: string; days: WorkoutDay[] }>();
  for (const d of days) {
    if (d.programId === null) continue;
    const group = programGroups.get(d.programId) ?? { name: d.programName ?? "", days: [] };
    group.days.push(d);
    programGroups.set(d.programId, group);
  }

  return (
    <div className="p-4 space-y-3">
      <ThisWeekStrip />
      <h1 className="text-2xl font-bold">Today's Workout</h1>
      <label className="block text-sm text-gray-500">
        Workout date
        <input
          aria-label="Workout date"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          onClick={(e) => {
            // Open the native picker when tapping anywhere in the field, not just the icon.
            try {
              e.currentTarget.showPicker?.();
            } catch {
              /* showPicker unsupported / not allowed — fall back to default behavior */
            }
          }}
          className="mt-1 block w-full rounded-lg border p-2 text-base text-black"
        />
      </label>

      {[...programGroups.entries()].map(([programId, group]) => {
        const suggested = group.days.find((d) => d.isAvailable);
        const rest = group.days.filter((d) => d !== suggested).sort((a, b) => (a.programPosition ?? 0) - (b.programPosition ?? 0));
        const expanded = expandedPrograms[programId] ?? false;
        return (
          <div key={programId} className="space-y-2">
            {suggested && dayCard(suggested)}
            {rest.length > 0 && (
              <>
                <button
                  className="text-sm text-gray-500 underline"
                  onClick={() => setExpandedPrograms((prev) => ({ ...prev, [programId]: !expanded }))}
                >
                  {expanded ? "hide" : `show all ${group.days.length} days in ${group.name}`}
                </button>
                {expanded && <div className="space-y-2 opacity-70">{rest.map(dayCard)}</div>}
              </>
            )}
          </div>
        );
      })}

      {untracked.map(dayCard)}
    </div>
  );
}
