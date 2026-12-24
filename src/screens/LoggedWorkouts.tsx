import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { db } from "../data";
import { sessionCompletesDay } from "../data/DataLayer";
import type { RidePlanVersion, Session, WorkoutDay } from "../types";
import { formatSessionDate } from "../lib/date";
import { fetchRidePlans, rideSessionText, sessionRideRef, type RidePlanRef } from "./ridePlanLookup";

/**
 * A session is empty when it completes nothing and records no ride (AI-900): a ride session is
 * never empty, so "Delete all empty sessions" never deletes one.
 */
export const isEmptySession = (s: Session): boolean => !sessionCompletesDay(s) && s.ridePlanId === null;

export default function LoggedWorkouts() {
  const navigate = useNavigate();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [days, setDays] = useState<WorkoutDay[]>([]);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [bulkConfirming, setBulkConfirming] = useState(false);
  const [ridePlans, setRidePlans] = useState<Record<string, RidePlanVersion | null>>({});

  const load = useCallback(async () => {
    const ss = await db.listSessions();
    setSessions(ss);
    setDays(await db.getWorkoutDays());
    const refs = ss.map(sessionRideRef).filter((r): r is RidePlanRef => r !== null);
    if (refs.length > 0) setRidePlans(await fetchRidePlans(db, refs));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  function dayName(workoutDayId: string | null) {
    if (!workoutDayId) return "Blank session";
    return days.find((d) => d.id === workoutDayId)?.name ?? "Blank session";
  }

  const emptySessions = sessions.filter(isEmptySession);

  async function confirmDelete(id: string) {
    setConfirmingId(null);
    setSessions((prev) => prev.filter((s) => s.id !== id));
    await db.deleteSession(id);
    await load();
  }

  async function confirmBulkDelete() {
    const idsToDelete = emptySessions.map((s) => s.id);
    setBulkConfirming(false);
    setSessions((prev) => prev.filter((s) => !idsToDelete.includes(s.id)));
    await Promise.all(idsToDelete.map((id) => db.deleteSession(id)));
    await load();
  }

  return (
    <div className="p-4 space-y-4">
      <h1 className="text-xl font-bold">Logged Workouts</h1>
      {emptySessions.length > 0 &&
        (bulkConfirming ? (
          <div className="flex gap-2 items-center">
            <span className="text-sm text-gray-600">
              Delete {emptySessions.length} empty session{emptySessions.length === 1 ? "" : "s"}?
            </span>
            <button
              aria-label="confirm delete all empty sessions"
              onClick={confirmBulkDelete}
              className="text-white bg-red-600 rounded text-sm px-2 py-1"
            >
              Confirm
            </button>
            <button
              aria-label="cancel delete all empty sessions"
              onClick={() => setBulkConfirming(false)}
              className="text-sm px-2 border rounded"
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            aria-label="delete all empty sessions"
            onClick={() => setBulkConfirming(true)}
            className="text-sm text-red-600 px-2"
          >
            Delete all empty sessions
          </button>
        ))}
      <ul className="space-y-2">
        {sessions.map((s) => {
          const label = formatSessionDate(s.performedOn);
          const isEmpty = isEmptySession(s);
          const ride = rideSessionText(s, ridePlans);
          return (
            <li key={s.id} className="flex justify-between items-center border-b py-2">
              <div>
                <div className={`font-medium ${isEmpty ? "text-gray-400" : ""}`}>
                  {label}
                  {isEmpty && (
                    <span className="ml-2 text-xs font-normal text-gray-400 border border-gray-300 rounded px-1 py-0.5">
                      Empty
                    </span>
                  )}
                </div>
                <div className="text-sm text-gray-500">{dayName(s.workoutDayId)}</div>
                {ride && <div className="text-sm text-gray-700">{ride}</div>}
              </div>
              {confirmingId === s.id ? (
                <span className="flex gap-2">
                  <button
                    aria-label={`confirm delete session on ${label}`}
                    onClick={() => confirmDelete(s.id)}
                    className="text-white bg-red-600 rounded text-sm px-2 py-1"
                  >
                    Confirm
                  </button>
                  <button
                    aria-label={`cancel delete session on ${label}`}
                    onClick={() => setConfirmingId(null)}
                    className="text-sm px-2 border rounded"
                  >
                    Cancel
                  </button>
                </span>
              ) : (
                <span className="flex gap-2">
                  <button
                    aria-label={`detail for session on ${label}`}
                    onClick={() => navigate(`/session/${s.id}/summary`, { state: { from: "/workouts" } })}
                    className="text-sm px-2 py-1 border rounded"
                  >
                    Detail
                  </button>
                  <button
                    aria-label={`delete session on ${label}`}
                    onClick={() => setConfirmingId(s.id)}
                    className="text-red-600 text-sm px-2"
                  >
                    Delete
                  </button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {sessions.length === 0 && <p className="text-gray-500">No logged sessions yet.</p>}
    </div>
  );
}
