import type { EventEnvelope } from "@my-wife/contracts";
import { SETTINGS } from "@my-wife/contracts";
import { wakeGraceMinutes } from "./checkin-lateness";
import { zoneParts, zoneSetting, zonedInstant } from "./review";
import { buildStarterRoutines, effectiveLevel, type RoutineDeps } from "./routines";

const MINUTE_MS = 60_000;
const pad = (n: number) => String(n).padStart(2, "0");

export type CheckinMethod = "photo_challenge" | "button" | "web_activity";
const METHODS: readonly string[] = ["photo_challenge", "button", "web_activity"];

export interface CommitSettings {
  method: CheckinMethod;
  graceMinutes: number;
  weight: number;
  faultType: "wake_late" | "bedtime_missed" | "routine_missed";
}

const nonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/**
 * Settings of a committed routine (spec 22 section 1). `routine.commit.<routine>` wins when valid;
 * otherwise the global keys are the defaults: `routine.wake_grace_minutes` for the grace of every
 * routine, `fault.weight.wake_late`, `fault.weight.bedtime_missed` and `fault.weight.routine_missed`
 * for the weight. Each invalid field falls back on its own.
 */
export function resolveCommitSettings(raw: Record<string, unknown>, routineId: string): CommitSettings {
  const own = raw[`routine.commit.${routineId}`] as
    | { method?: unknown; grace_minutes?: unknown; fault_weight?: unknown }
    | undefined;
  const faultType =
    routineId === "wake" ? "wake_late" : routineId === "sleep" ? "bedtime_missed" : "routine_missed";
  const globalWeight = raw[`fault.weight.${faultType}`];
  const defaultMethod: CheckinMethod =
    routineId === "wake" ? "photo_challenge" : routineId === "sleep" ? "web_activity" : "button";
  return {
    method:
      typeof own?.method === "string" && METHODS.includes(own.method)
        ? (own.method as CheckinMethod)
        : defaultMethod,
    graceMinutes: nonNegInt(own?.grace_minutes) ? own.grace_minutes : wakeGraceMinutes(raw),
    weight: nonNegInt(own?.fault_weight)
      ? own.fault_weight
      : nonNegInt(globalWeight)
        ? globalWeight
        : (SETTINGS[`fault.weight.${faultType}`].default as number),
    faultType,
  };
}

/**
 * Records a check-in for a routine (the button). The time is the server's `at`, the hard fact;
 * a second check-in on the same day keeps the first.
 */
export async function recordRoutineCheckin(
  deps: RoutineDeps,
  userId: string,
  routineId: string,
  at: Date,
): Promise<{ recorded: boolean }> {
  const raw = await deps.readSettings(userId);
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const p = zoneParts(at.getTime(), zone);
  const date = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
  const routine = buildStarterRoutines(raw).find((r) => r.id === routineId);
  if (!routine || deps.store.hasCheckin(userId, routineId, date)) return { recorded: false };
  const kind = routine.kind === "meal" || routine.kind === "exercise" ? routine.kind : undefined;
  if (kind) {
    await deps.plan.publish({
      id: `routine-checkin-${userId}-${routineId}-${date}`,
      type: "routine.checkin_recorded",
      occurredAt: deps.plan.now().toISOString(),
      userId,
      schemaVersion: 1,
      payload: { kind, at: at.toISOString(), minutesLate: 0 },
    } as EventEnvelope);
  }
  deps.store.putCheckin(userId, routineId, date);
  return { recorded: true };
}

/**
 * For every committed routine with a window (the meals) using the button method: when the window
 * end plus the routine's grace passed with no check-in today, emits `routine.late_detected`
 * (`routine_missed`) with the routine's weight, once per routine and day. `now` is a parameter.
 */
export async function runMissedCheckinsForUser(
  deps: RoutineDeps,
  userId: string,
  now: Date,
): Promise<void> {
  const raw = await deps.readSettings(userId);
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const nowMs = now.getTime();
  const p = zoneParts(nowMs, zone);
  const date = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
  for (const r of buildStarterRoutines(raw)) {
    if (!r.window || effectiveLevel(deps.store, userId, r, now) !== "commit") continue;
    const c = resolveCommitSettings(raw, r.id);
    if (c.method !== "button") continue;
    const [th, tm] = r.window.to.split(":").map(Number) as [number, number];
    const endMs = zonedInstant(p.y, p.mo, p.d, th, tm, zone);
    const deadlineMs = endMs + c.graceMinutes * MINUTE_MS;
    if (nowMs < deadlineMs || deps.store.hasCheckin(userId, r.id, date)) continue;
    const id = `routine-missed-${userId}-${r.id}-${date}`;
    if (deps.store.hasReminded(id)) continue;
    await deps.plan.publish({
      id,
      type: "routine.late_detected",
      occurredAt: deps.plan.now().toISOString(),
      userId,
      schemaVersion: 1,
      payload: {
        routine: r.kind,
        faultType: c.faultType,
        occurredAt: new Date(deadlineMs).toISOString(),
        minutesLate: Math.max(1, Math.floor((nowMs - endMs) / MINUTE_MS)),
        weight: c.weight,
      },
    } as EventEnvelope);
    deps.store.markReminded(id);
  }
}

export async function runMissedCheckinsJob(
  deps: RoutineDeps,
  now: Date,
): Promise<{ checked: number; failed: string[] }> {
  const users = [...new Set(deps.plan.store.allWeeks().map((w) => w.userId))];
  const failed: string[] = [];
  for (const userId of users) {
    try {
      await runMissedCheckinsForUser(deps, userId, now);
    } catch {
      failed.push(userId);
    }
  }
  return { checked: users.length, failed };
}
