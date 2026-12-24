import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { localDateString } from "../../lib/date";
import { DAY_MS } from "../../metrics/dates";
import type { Step } from "../../ridePlans";
import { IDLE, formatClock, readSavedTimer, restoreTimer, saveTimer, start as clockStart, useRideTimer, useWakeLock } from "../../ridePlans/timer";
import type { RidePlanVersion } from "../../types";
import { PLAN_NEUTRAL_BG, PLAN_NEUTRAL_TEXT, ZoneProfileStrip, planZoneColor, planZoneTextColor, stepZone } from "../components";
import { cadenceText, parsePlan, targetText, zoneText } from "../components/ridePlanText";
import { useRideDb } from "../RideDb";
import { eftpOf, ftpInUse } from "../settings/ftp";
import { useLoad } from "../stats/useLoad";

interface TimerData {
  ftpW: number | null;
  /** The plan's head version; null when the plan is missing or deleted. */
  head: RidePlanVersion | null;
  /** The version a saved run in progress was started on, when it is not the head. */
  pinned: RidePlanVersion | null;
  /** The name of the `?day` workout day the ride completes (AI-900); null without `?day` or when not found. */
  dayName: string | null;
}


/**
 * Ride plan timer (AI-897): a full-screen countdown through a saved plan. A run in progress keeps
 * the version it was started on, so a later save through the MCP never alters it; a new start
 * uses the head.
 */
export default function RidePlanTimer() {
  const { planId = "" } = useParams();
  const [searchParams] = useSearchParams();
  // AI-900: opened from a ride day on Home; finishing the ride completes that day.
  const dayId = searchParams.get("day") || null;
  const db = useRideDb();

  const load = useCallback(async (): Promise<TimerData> => {
    const nowMs = Date.now();
    const saved = readSavedTimer(planId);
    const [settings, rides, head, days] = await Promise.all([
      db.getAthleteSettings(),
      // The same window the Settings screen reads for its eFTP.
      db.listExternalActivities({ from: new Date(nowMs - 92 * DAY_MS).toISOString(), to: new Date(nowMs).toISOString() }),
      db.getRidePlan(planId),
      dayId ? db.getWorkoutDays().catch(() => []) : Promise.resolve([]),
    ]);
    const pinned = head && saved && saved.version !== head.version ? await db.getRidePlan(planId, saved.version) : null;
    const dayName = dayId ? (days.find((d) => d.id === dayId)?.name ?? null) : null;
    return { ftpW: ftpInUse(settings, eftpOf(rides, new Date(nowMs))).ftpW, head, pinned, dayName };
  }, [db, planId, dayId]);
  const state = useLoad(load);

  // Cleared by a reset or a new start: from then on the head is the plan that runs.
  const [keepPinned, setKeepPinned] = useState(true);
  const data = state.status === "ready" ? state.data : null;
  const plan = data ? (keepPinned && data.pinned ? data.pinned : data.head) : null;
  const parsed = useMemo(() => (plan ? parsePlan(plan.definition) : null), [plan]);

  if (state.status === "loading") return <Page>Loading…</Page>;
  if (state.status === "error") return <Page ready>Couldn't load this ride plan: {state.message}</Page>;
  if (!data?.head || !plan || !parsed) return <Page ready title="Ride plan not found">This plan doesn't exist or was deleted.</Page>;
  if (!parsed.ok) {
    return (
      <Page ready title={plan.name}>
        <div role="alert" className="rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          This plan (version {plan.version}) can't be run: {parsed.message}. Fix it through the exercise MCP.
        </div>
      </Page>
    );
  }

  const head = data.head;
  const onOldVersion = plan.version !== head.version;
  return (
    <TimerView
      // A new version is a new ride: remount, so the clock and the reset prompt start fresh.
      key={plan.version}
      planId={planId}
      plan={plan}
      steps={parsed.steps}
      ftpW={data.ftpW}
      onOldVersion={onOldVersion}
      startHead={() => {
        // Start on the head: save its running clock first, so the timer loads it on the switch.
        saveTimer(planId, head.version, clockStart(IDLE, Date.now()));
        setKeepPinned(false);
      }}
      onReset={() => setKeepPinned(false)}
      day={dayId ? { id: dayId, name: data.dayName } : null}
    />
  );
}

/** The non-timer states: a plain page with a way back to the library. */
function Page({ title, ready, children }: { title?: string; ready?: boolean; children: ReactNode }) {
  return (
    <div className="space-y-4 p-4" data-ready={ready ? "ride-plan-timer" : undefined}>
      <Link to="/plans" className="text-sm text-blue-700">
        ← Ride plans
      </Link>
      {title && <h1 className="text-2xl font-bold">{title}</h1>}
      <div className="text-sm text-gray-700">{children}</div>
    </div>
  );
}

/** Background and text colours for the current step: its zone colour, or neutral with no power target. */
function stepColors(step: Step | null, finished: boolean): CSSProperties {
  const zone = step && !finished ? stepZone(step) : null;
  if (zone === null) return { backgroundColor: PLAN_NEUTRAL_BG, color: PLAN_NEUTRAL_TEXT };
  return { backgroundColor: planZoneColor(zone), color: planZoneTextColor(zone) };
}

const buttonClass =
  "min-h-[48px] flex-1 rounded-xl bg-white/90 px-3 py-3 text-base font-semibold text-gray-900 shadow-sm disabled:opacity-40";

function TimerView({
  planId,
  plan,
  steps,
  ftpW,
  onOldVersion,
  startHead,
  onReset,
  day,
}: {
  planId: string;
  plan: RidePlanVersion;
  steps: readonly Step[];
  ftpW: number | null;
  /** The run in progress is on an older version than the head. */
  onOldVersion: boolean;
  startHead(): void;
  onReset(): void;
  /** The workout day this ride completes (`?day`); null when the timer was opened on its own. */
  day: { id: string; name: string | null } | null;
}) {
  const t = useRideTimer({ planId, version: plan.version, steps });
  const wake = useWakeLock(t.status === "running");
  const [confirmReset, setConfirmReset] = useState(false);

  const finished = t.status === "finished";
  const save = useRideCompletion(planId, plan.version, day?.id ?? null, finished);
  const step = t.step;
  const zone = step ? stepZone(step) : null;
  const target = step ? targetText(step, ftpW) : "";
  // The large slot shows the cue only when there is no power or cadence target; the cue line then repeats nothing.
  const cueInSlot = !!step && !step.power && !step.cadence;
  const next = t.next;

  const primary =
    t.status === "running"
      ? { label: "Pause", run: t.actions.pause }
      : t.status === "paused"
        ? { label: "Resume", run: t.actions.resume }
        : {
            label: finished ? "Start again" : "Start",
            run: () => {
              setConfirmReset(false);
              if (onOldVersion) startHead();
              else t.actions.start();
            },
          };

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col gap-3 overflow-y-auto p-4 landscape:p-3"
      style={stepColors(step, finished)}
      data-ready="ride-plan-timer"
      data-status={t.status}
      data-zone={zone ?? "none"}
    >
      <header className="flex items-center justify-between gap-2 text-sm">
        <Link to="/plans" className="rounded-lg bg-white/80 px-3 py-2 font-medium text-gray-900">
          ← Plans
        </Link>
        <h1 className="min-w-0 flex-1 truncate text-center text-base font-semibold">{plan.name}</h1>
        <span className="tabular-nums opacity-80">
          Step {t.stepIndex + 1} of {steps.length}
        </span>
      </header>

      {(wake === "unsupported" || wake === "error") && (
        <p className="self-center rounded bg-white/80 px-2 py-0.5 text-xs text-gray-800" data-testid="wake-lock-status" role="status">
          {wake === "unsupported" ? "Screen may sleep: this browser can't keep it on" : "Screen may sleep: keep-awake was refused"}
        </p>
      )}
      {ftpW === null && (
        <p className="self-center rounded bg-white/80 px-2 py-0.5 text-xs text-gray-800">
          No FTP yet, so targets are % FTP.{" "}
          <Link to="/settings" className="text-blue-700 underline">
            Set it in Settings
          </Link>
        </p>
      )}
      {onOldVersion && (
        <p className="self-center rounded bg-white/80 px-2 py-0.5 text-xs text-gray-800" data-testid="pinned-version">
          Running version {plan.version}; reset to use the latest
        </p>
      )}

      <main className="flex flex-1 flex-col justify-center gap-3 landscape:grid landscape:grid-cols-2 landscape:items-center landscape:gap-6">
        <section className="flex flex-col items-center text-center" aria-label="Current section">
          <div className="text-xl font-semibold" data-testid="step-label">
            {finished ? "Ride complete" : (step?.label ?? "")}
          </div>
          {!finished && <div className="text-sm opacity-80">{zone !== null ? zoneText(zone) : "No power target"}</div>}
          {!finished && (
            <div
              className="mt-1 font-bold leading-tight"
              style={{ fontSize: "clamp(1.75rem, min(10vw, 11vh), 5rem)" }}
              data-testid="target"
            >
              {target || "—"}
            </div>
          )}
          {!finished && step?.power && step.cadence && <div className="text-lg">{cadenceText(step.cadence)}</div>}
          <div
            className="font-bold tabular-nums leading-none"
            style={{ fontSize: "clamp(3.5rem, min(24vw, 30vh), 14rem)" }}
            aria-label="Time left in section"
            data-testid="section-left"
          >
            {formatClock(t.stepRemaining_s)}
          </div>
        </section>

        <section className="flex flex-col gap-3" aria-label="Ride">
          <div className="flex items-baseline justify-center gap-2 text-lg">
            <span className="opacity-80">Ride left</span>
            <span className="text-2xl font-semibold tabular-nums" data-testid="ride-left">
              {formatClock(t.rideRemaining_s)}
            </span>
          </div>
          {step?.cue && !cueInSlot && !finished && (
            <p className="text-center text-lg italic" data-testid="cue">
              {step.cue}
            </p>
          )}
          {day && save.status !== "idle" && <SaveStatus save={save} dayName={day.name} />}
          <p className="text-center text-base" data-testid="next">
            {next ? (
              <>
                Next: <span className="font-semibold">{next.label}</span> {targetText(next, ftpW)} {formatClock(next.duration_s)}
              </>
            ) : finished ? (
              "Nice work."
            ) : (
              "Last section"
            )}
          </p>
          <div className="rounded-lg bg-white/90 p-1">
            <ZoneProfileStrip steps={steps} progress={t.progress} className="h-12 w-full" />
          </div>

          {confirmReset ? (
            <div className="flex items-center gap-2" role="group" aria-label="Confirm reset">
              <span className="flex-1 text-center font-medium">Reset the ride?</span>
              <button
                type="button"
                className={buttonClass}
                onClick={() => {
                  setConfirmReset(false);
                  t.actions.reset();
                  onReset();
                }}
              >
                Yes, reset
              </button>
              <button type="button" className={buttonClass} onClick={() => setConfirmReset(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <div className="flex gap-2">
              <button type="button" className={buttonClass} onClick={t.actions.back} disabled={t.status === "idle"}>
                Back
              </button>
              <button type="button" className={`${buttonClass} flex-[2]`} onClick={primary.run}>
                {primary.label}
              </button>
              <button
                type="button"
                className={buttonClass}
                onClick={t.actions.skip}
                disabled={t.status !== "running" && t.status !== "paused"}
              >
                Skip
              </button>
              <button type="button" className={buttonClass} onClick={() => setConfirmReset(true)} disabled={t.status === "idle"}>
                Reset
              </button>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

type SaveState = { status: "idle" | "unsaved" | "saving" | "saved" } | { status: "error"; message: string };

/**
 * Saves a finished ride to its workout day (AI-900): `completeRideSession` once per finish, with
 * the version ridden and today's local date. A run that was already finished when the screen
 * opened (a stored `finished` clock, perhaps from another day, or one whose save failed) is not
 * saved on its own: it offers "Save to <day>". One that was running and ran out while the screen
 * was away is saved. Without a day, nothing is saved.
 */
function useRideCompletion(planId: string, version: number, dayId: string | null, finished: boolean) {
  const db = useRideDb();
  const [state, setState] = useState<SaveState>({ status: "idle" });
  // Armed until a finish is saved; a stored finished clock starts disarmed.
  const armed = useRef<boolean | null>(null);
  if (armed.current === null) armed.current = restoreTimer(planId, version)?.status !== "finished";
  // Bumped by each save and each new run, so a late result from an older one is dropped.
  const attempt = useRef(0);

  const run = useCallback(() => {
    if (!dayId) return;
    const mine = ++attempt.current;
    setState({ status: "saving" });
    db.completeRideSession({ workoutDayId: dayId, ridePlanId: planId, ridePlanVersion: version, date: localDateString() }).then(
      () => mine === attempt.current && setState({ status: "saved" }),
      (err: unknown) => mine === attempt.current && setState({ status: "error", message: err instanceof Error ? err.message : String(err) }),
    );
  }, [db, dayId, planId, version]);

  useEffect(() => {
    if (!finished) {
      // A new run: its finish saves again (idempotent per day and date), and the old message goes.
      if (!armed.current) {
        attempt.current++;
        setState({ status: "idle" });
      }
      armed.current = true;
      return;
    }
    if (!dayId) return;
    if (!armed.current) {
      // Finished before this screen opened: let the rider save it to this day by hand.
      setState((s) => (s.status === "idle" ? { status: "unsaved" } : s));
      return;
    }
    armed.current = false;
    run();
  }, [finished, dayId, run]);

  return { ...state, retry: run };
}

function SaveStatus({ save, dayName }: { save: SaveState & { retry(): void }; dayName: string | null }) {
  const box = "self-center rounded-lg bg-white/90 px-3 py-2 text-center text-sm text-gray-900";
  if (save.status === "unsaved") {
    return (
      <div className={box}>
        <button type="button" className="rounded-lg bg-black px-3 py-2 font-semibold text-white" onClick={save.retry}>
          Save to {dayName ?? "your workout day"}
        </button>
      </div>
    );
  }
  if (save.status === "saving") return <p className={box} role="status">Saving…</p>;
  if (save.status === "saved") {
    return (
      <p className={box} role="status" data-testid="ride-saved">
        Saved to {dayName ?? "your workout day"}.{" "}
        <Link to="/" className="font-semibold text-blue-700 underline">
          Home
        </Link>
      </p>
    );
  }
  if (save.status === "error") {
    return (
      <div className={`${box} space-y-2`} role="alert">
        <p>Couldn't save the ride: {save.message}</p>
        <button type="button" className="rounded-lg bg-black px-3 py-2 font-semibold text-white" onClick={save.retry}>
          Retry
        </button>
      </div>
    );
  }
  return null;
}
