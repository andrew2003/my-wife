/**
 * The fault behind `routine.late_detected` (spec 22 section 1, spec 12 section 1). Pure: what the
 * event says in, the signal that counts it once and the period evidence is compared with out.
 */
import {
  SETTINGS,
  type EventEnvelope,
  type EventPayload,
  type FaultType,
} from "@my-wife/contracts";

const MINUTE_MS = 60_000;

/** A period as stored on the ledger entry, ISO times. */
export type EvidenceSpan = { from: string; to: string };

const faultTypeOf = (routine: string): FaultType =>
  routine === "wake" ? "wake_late" : routine === "sleep" ? "bedtime_missed" : "routine_missed";

/** False when the fault type is not the one of the routine, so the event is set aside. */
export function isRoutineFault(p: EventPayload<"routine.late_detected">): boolean {
  return p.faultType === faultTypeOf(p.routine);
}

/**
 * `wake` and `sleep` happen once a day, so the fact is their scheduled time: a second event of the
 * same morning or night is the same fault. `occurredAt - minutesLate` is that time plus less than
 * a minute, and scheduled times are whole minutes. Other routines share a kind (two meals), so only
 * the publisher's id, one per routine and day, tells them apart.
 *
 * The evidence period: for a wake-up, from the wake time to wake time plus grace, and never up to
 * the late check-in itself; for bedtime, from bedtime to the recorded web activity; for another
 * routine, its check-in window of that day plus grace, as the event carries it. An event without a
 * usable window keeps the instant it occurred.
 */
export function routineSignal(
  event: EventEnvelope,
  wakeGraceMinutes: number = SETTINGS["routine.wake_grace_minutes"].default,
): { signalRef: string; evidenceSpan?: EvidenceSpan } {
  const p = event.payload as EventPayload<"routine.late_detected">;
  if (p.faultType === "routine_missed") {
    const signalRef = `routine:${event.id}`;
    const window = p.checkinWindow;
    return window && Date.parse(window.from) <= Date.parse(window.to)
      ? { signalRef, evidenceSpan: { from: window.from, to: window.to } }
      : { signalRef };
  }
  const at = Date.parse(p.occurredAt);
  const scheduled = Math.floor((at - p.minutesLate * MINUTE_MS) / MINUTE_MS) * MINUTE_MS;
  const to =
    p.faultType === "wake_late" ? Math.min(scheduled + wakeGraceMinutes * MINUTE_MS, at - 1) : at;
  const from = new Date(scheduled).toISOString();
  return {
    signalRef: `routine:${p.faultType}:${from}`,
    evidenceSpan: { from, to: new Date(to).toISOString() },
  };
}
