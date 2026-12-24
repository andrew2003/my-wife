import type { EventEnvelope } from "@my-wife/contracts";
import { SETTINGS } from "@my-wife/contracts";
import { isDueForVerdict, isPastGrace, wakeGraceMinutes } from "./checkin-lateness";
import { checkinDate, customOccurrence, customRoutine, dateAround } from "./custom-checkin";
import { waivedByOutage } from "./outages";
import { heldAt, stricter, type HeldObligation } from "./routine-held";
import { zoneParts, zoneSetting, zonedInstant } from "./review";
import { wakeTimeOf } from "./routine-blocks";
import { isDeleted, type RoutineDef } from "./routine-defs";
import {
  buildStarterRoutines,
  effectiveLevel,
  MISSED_ID_PREFIX,
  type RoutineDeps,
  type RoutineKind,
  type WakeAsk,
} from "./routines";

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

const nonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0;

/**
 * True when a committed routine can be judged by `method` (decision MW-749): web activity for
 * bedtime, a photo or the button for wake-up, the button for every other routine.
 */
export const isJudgedMethod = (routineId: string, method: CheckinMethod): boolean =>
  routineId === "sleep"
    ? method === "web_activity"
    : method === "button" || (routineId === "wake" && method === "photo_challenge");

/**
 * Settings of a committed routine (spec 22 section 1). `routine.commit.<routine>` wins when valid;
 * otherwise the global keys are the defaults: `routine.wake_grace_minutes` for the grace of every
 * routine, `fault.weight.wake_late`, `fault.weight.bedtime_missed` and `fault.weight.routine_missed`
 * for the weight. Each invalid field falls back on its own.
 *
 * `dayStartMs` is an instant of the judged day (window start, wake time, bedtime): one before the
 * end of `routine.held.<routine>` keeps the stricter values held there (#1733).
 */
export function resolveCommitSettings(
  raw: Record<string, unknown>,
  routineId: string,
  dayStartMs?: number,
): CommitSettings {
  const own = raw[`routine.commit.${routineId}`] as
    { method?: unknown; grace_minutes?: unknown; fault_weight?: unknown } | undefined;
  const faultType =
    routineId === "wake"
      ? "wake_late"
      : routineId === "sleep"
        ? "bedtime_missed"
        : "routine_missed";
  const globalWeight = raw[`fault.weight.${faultType}`];
  const defaultMethod: CheckinMethod =
    routineId === "wake" ? "photo_challenge" : routineId === "sleep" ? "web_activity" : "button";
  const chosen = {
    // Web activity proves nothing about getting up, so a wake-up never uses it.
    method:
      typeof own?.method === "string" &&
      METHODS.includes(own.method) &&
      !(routineId === "wake" && own.method === "web_activity")
        ? (own.method as CheckinMethod)
        : defaultMethod,
    graceMinutes: nonNegInt(own?.grace_minutes) ? own.grace_minutes : wakeGraceMinutes(raw),
    faultWeight: nonNegInt(own?.fault_weight)
      ? own.fault_weight
      : nonNegInt(globalWeight)
        ? globalWeight
        : (SETTINGS[`fault.weight.${faultType}`].default as number),
    // Times are already those of the settings view.
    time: "00:00",
  };
  const holds = raw[`routine.held.${routineId}`] as HeldObligation[] | undefined;
  const held = dayStartMs === undefined ? undefined : heldAt(holds, dayStartMs);
  const inForce = held ? stricter(routineId, { ...held, time: undefined }, chosen) : chosen;
  return {
    method: inForce.method,
    graceMinutes: inForce.graceMinutes,
    weight: inForce.faultWeight,
    faultType,
  };
}

/**
 * True when nothing was promised by `deadlineMs`, so there is no fault: the routine went to
 * `commit`, or a starter was first stored, only after it. The settings view carries both dates
 * (`overlayRoutineSettings`).
 */
export function committedAfter(
  raw: Record<string, unknown>,
  routineId: string,
  deadlineMs: number,
): boolean {
  return [`routine.committed_since.${routineId}`, `routine.seeded_at.${routineId}`].some((key) => {
    const since = raw[key];
    return typeof since === "string" && Date.parse(since) > deadlineMs;
  });
}

const dateOf = (p: { y: number; mo: number; d: number }) => `${p.y}-${pad(p.mo)}-${pad(p.d)}`;

/** Wake time (UTC ms) of a local day, weekend profile applied. */
function wakeInstant(raw: Record<string, unknown>, date: string): number {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const [h, m] = wakeTimeOf(raw, date).split(":").map(Number) as [number, number];
  return zonedInstant(y, mo, d, h, m, zoneSetting(raw["calendar.time_zone"]));
}

/**
 * Marks a day's window as seen open at `commit` with the button method; a moved window end is a
 * new window.
 */
const openId = (
  userId: string,
  routine: ReturnType<typeof buildStarterRoutines>[number],
  date: string,
) => `routine-commit-open-${userId}-${routine.id}-${date}-${routine.window?.to}`;

/** A bus that cannot answer counts as a reply still waiting. */
async function noReplyWaiting(deps: RoutineDeps, now: Date): Promise<boolean> {
  return deps.repliesDrained ? deps.repliesDrained(now).catch(() => false) : true;
}

/**
 * Emits `routine.late_detected` (`routine_missed`) once per routine and day when the check-in
 * came after the deadline (window end plus grace), or when none came and `now` passed it. A late
 * check-in does not erase the miss. Applies to a committed routine with a window and the button
 * method.
 */
async function emitMissedIfDue(
  deps: RoutineDeps,
  userId: string,
  raw: Record<string, unknown>,
  routine: ReturnType<typeof buildStarterRoutines>[number],
  day: { y: number; mo: number; d: number },
  now: Date,
): Promise<void> {
  if (!routine.window || effectiveLevel(deps.store, userId, routine, now) !== "commit") return;
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const date = dateOf(day);
  const since = deps.checkinsHeldSince;
  if (since && zonedInstant(day.y, day.mo, day.d, 0, 0, zone) < since.getTime()) return;
  const [fh, fm] = routine.window.from.split(":").map(Number) as [number, number];
  const [th, tm] = routine.window.to.split(":").map(Number) as [number, number];
  // An asked meal is judged by what its question said (#1747). A question asked at `track`
  // promised nothing, so it is no ground for a fault.
  const question = deps.store.getAsked(userId, routine.id, date);
  const asked = question?.trackOnly ? undefined : question;
  if (asked && !asked.reachable) return;
  const startMs = asked?.startMs ?? zonedInstant(day.y, day.mo, day.d, fh, fm, zone);
  const endMs = asked?.dueMs ?? zonedInstant(day.y, day.mo, day.d, th, tm, zone);
  const resolved = resolveCommitSettings(raw, routine.id, startMs);
  if (resolved.method !== "button") return;
  const c = asked ? { ...resolved, graceMinutes: asked.graceMinutes } : resolved;
  const deadlineMs = endMs + c.graceMinutes * MINUTE_MS;
  if (committedAfter(raw, routine.id, deadlineMs)) return;
  // A ticking service blames only a window it saw open at `commit` with the button method:
  // raising a routine or switching its method after the window asks nothing of that day. A
  // question that was sent is proof enough.
  const seenOpen = () => deps.store.hasReminded(userId, openId(userId, routine, date));
  if (deps.checkinsHeldSince && !asked && !seenOpen()) return;
  await emitIfMissed(
    deps,
    userId,
    { routineId: routine.id, kind: routine.kind, date, startMs, dueMs: endMs, commit: c },
    now,
  );
}

/**
 * A user routine is judged only for a question that could reach the user, by the deadline it
 * named: a later edit of the grace, time or time zone does not move it.
 */
async function emitCustomMissedIfDue(
  deps: RoutineDeps,
  userId: string,
  raw: Record<string, unknown>,
  def: RoutineDef,
  date: string,
  now: Date,
): Promise<void> {
  const asked = deps.store.getAsked(userId, def.id, date);
  if (!asked?.reachable || asked.trackOnly) return;
  const { dueMs, graceMinutes } = asked;
  if (isDeleted(def, new Date(dueMs))) return;
  if (effectiveLevel(deps.store, userId, def, new Date(dueMs)) !== "commit") return;
  const since = deps.checkinsHeldSince;
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const zone = zoneSetting(raw["calendar.time_zone"]);
  if (since && zonedInstant(y, mo, d, 0, 0, zone) < since.getTime()) return;
  const c = resolveCommitSettings(raw, def.id, dueMs);
  if (c.method !== "button") return;
  const commit = { ...c, graceMinutes };
  await emitIfMissed(
    deps,
    userId,
    { routineId: def.id, kind: def.kind, date, startMs: dueMs, dueMs, commit },
    now,
  );
}

/** Publishes the fault of one routine and day once, when its check-in is late or missing. */
async function emitIfMissed(
  deps: RoutineDeps,
  userId: string,
  due: {
    routineId: string;
    kind: RoutineKind;
    date: string;
    startMs: number;
    /** The grace counts from here. */
    dueMs: number;
    commit: CommitSettings;
  },
  now: Date,
): Promise<void> {
  const { routineId, date, startMs, dueMs, commit: c } = due;
  const deadlineMs = dueMs + c.graceMinutes * MINUTE_MS;
  const checkin = deps.store.getCheckin(userId, routineId, date);
  const judgeable = checkin
    ? isPastGrace(dueMs, Date.parse(checkin), c.graceMinutes)
    : isDueForVerdict(dueMs, now.getTime(), c.graceMinutes);
  if (!judgeable) return;
  const id = `${MISSED_ID_PREFIX}${userId}-${routineId}-${date}`;
  if (deps.store.hasReminded(userId, id)) return;
  if (waivedByOutage(deps, userId, routineId, date, startMs, deadlineMs)) return;
  // Silence proves nothing while a tap may be waiting on the bus; a later tick decides.
  if (!checkin && !(await noReplyWaiting(deps, now))) return;
  await deps.plan.publish({
    id,
    type: "routine.late_detected",
    occurredAt: deps.plan.now().toISOString(),
    userId,
    schemaVersion: 1,
    payload: {
      routine: due.kind,
      faultType: c.faultType,
      occurredAt: new Date(deadlineMs).toISOString(),
      // Without a check-in the deadline counts, however late the verdict is.
      minutesLate: checkin
        ? Math.max(1, Math.floor((Date.parse(checkin) - dueMs) / MINUTE_MS))
        : c.graceMinutes + 1,
      weight: c.weight,
      checkinWindow: {
        from: new Date(startMs).toISOString(),
        to: new Date(deadlineMs).toISOString(),
      },
    },
  } as EventEnvelope);
  deps.store.markReminded(userId, id);
}

/**
 * A missed or late I-am-up check-in: `wake_late` at `commit` (spec 22 section 1). Only a button
 * that reached the user counts, and the level is the one in force at the deadline.
 */
async function emitWakeMissedIfDue(
  deps: RoutineDeps,
  userId: string,
  raw: Record<string, unknown>,
  date: string,
  now: Date,
): Promise<void> {
  const ask = deps.store.getWakeAsk(userId, date);
  const routine = buildStarterRoutines(raw).find((r) => r.id === "wake");
  if (!ask || ask.judged || !routine) return;
  const wakeMs = Date.parse(ask.wakeAt);
  const deadlineMs = wakeMs + ask.graceMinutes * MINUTE_MS;
  const checkin = deps.store.getCheckin(userId, "wake", date);
  if (!checkin && !isDueForVerdict(wakeMs, now.getTime(), ask.graceMinutes)) return;
  const late = !checkin || isPastGrace(wakeMs, Date.parse(checkin), ask.graceMinutes);
  let lateFault: WakeAsk["lateFault"];
  if (
    late &&
    !ask.excused &&
    effectiveLevel(deps.store, userId, routine, new Date(deadlineMs)) === "commit" &&
    !committedAfter(raw, "wake", deadlineMs)
  ) {
    // Not marked as judged: the waiver is decided again from the recorded outages.
    if (waivedByOutage(deps, userId, "wake", date, wakeMs, deadlineMs)) return;
    const c = resolveCommitSettings(raw, "wake", wakeMs);
    // `occurredAt - minutesLate` is the wake time: rules counts one wake-up once by it.
    const minutesLate = checkin
      ? Math.floor((Date.parse(checkin) - wakeMs) / MINUTE_MS)
      : ask.graceMinutes + 1;
    const occurredMs = checkin ? Date.parse(checkin) : wakeMs + minutesLate * MINUTE_MS;
    await deps.plan.publish({
      id: `routine-late-wake-button-${userId}-${date}`,
      type: "routine.late_detected",
      occurredAt: deps.plan.now().toISOString(),
      userId,
      schemaVersion: 1,
      payload: {
        routine: "wake",
        faultType: c.faultType,
        occurredAt: new Date(occurredMs).toISOString(),
        minutesLate,
        weight: c.weight,
        checkinWindow: { from: ask.wakeAt, to: new Date(deadlineMs).toISOString() },
      },
    } as EventEnvelope);
    lateFault = { occurredAt: new Date(occurredMs).toISOString(), minutesLate };
  }
  // Read again: an excuse may have been stored while the report was going out.
  deps.store.putWakeAsk(userId, date, {
    ...deps.store.getWakeAsk(userId, date)!,
    judged: true,
    ...(lateFault ? { lateFault } : {}),
  });
}

/** The local day before `p`. */
function previousDay(p: { y: number; mo: number; d: number }) {
  const t = new Date(Date.UTC(p.y, p.mo - 1, p.d) - 24 * 60 * MINUTE_MS);
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

async function publishCheckin(
  deps: RoutineDeps,
  userId: string,
  routineId: string,
  date: string,
  checkin: { kind: "meal" | "exercise" | "wake" | "custom"; at: Date; minutesLate: number },
): Promise<void> {
  await deps.plan.publish({
    id: `routine-checkin-${userId}-${routineId}-${date}`,
    type: "routine.checkin_recorded",
    occurredAt: deps.plan.now().toISOString(),
    userId,
    schemaVersion: 1,
    payload: { ...checkin, at: checkin.at.toISOString() },
  } as EventEnvelope);
}

/** The check-in of a user routine, late by the minutes past its routine time. */
async function recordCustomCheckin(
  deps: RoutineDeps,
  userId: string,
  raw: Record<string, unknown>,
  def: RoutineDef,
  at: Date,
  judge: Pick<RoutineDeps, "readSettings">,
  day?: string,
): Promise<{ recorded: boolean }> {
  const date = day ?? checkinDate(deps, userId, raw, def, at);
  if (deps.store.getCheckin(userId, def.id, date)) return { recorded: false };
  const dueMs =
    deps.store.getAsked(userId, def.id, date)?.dueMs ?? customOccurrence(def, raw, date)?.dueMs;
  const minutesLate =
    dueMs === undefined ? 0 : Math.max(0, Math.floor((at.getTime() - dueMs) / MINUTE_MS));
  await publishCheckin(deps, userId, def.id, date, { kind: "custom", at, minutesLate });
  deps.store.putCheckin(userId, def.id, date, at.toISOString());
  const judged = await judge.readSettings(userId).catch(() => undefined);
  if (judged) await emitCustomMissedIfDue(deps, userId, judged, def, date, at);
  return { recorded: true };
}

/**
 * Records a check-in for a routine (the button). The time is the server's `at`, the hard fact;
 * a second check-in on the same day keeps the first. A check-in after the deadline still counts
 * as missed. A wake-up is not checked in before its wake time. It is judged only when `judge` can
 * read the settings; otherwise the job does later. `day` names an earlier local day whose button
 * was pressed.
 */
export async function recordRoutineCheckin(
  deps: RoutineDeps,
  userId: string,
  routineId: string,
  at: Date,
  judge: Pick<RoutineDeps, "readSettings"> = deps,
  day?: string,
): Promise<{ recorded: boolean }> {
  const raw = await deps.readSettings(userId);
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const p = zoneParts(at.getTime(), zone);
  const date = day ?? dateOf(p);
  const routine = buildStarterRoutines(raw).find((r) => r.id === routineId);
  const own = routine ? undefined : customRoutine(deps, userId, routineId);
  if (own) return recordCustomCheckin(deps, userId, raw, own, at, judge, day);
  if (!routine || deps.store.getCheckin(userId, routineId, date)) return { recorded: false };
  let kind: "meal" | "exercise" | "wake" | undefined =
    routine.kind === "meal" || routine.kind === "exercise" ? routine.kind : undefined;
  let minutesLate = 0;
  if (routineId === "wake") {
    const ask = deps.store.getWakeAsk(userId, date);
    const wakeMs = ask ? Date.parse(ask.wakeAt) : wakeInstant(raw, date);
    if (at.getTime() < wakeMs) return { recorded: false };
    const level = effectiveLevel(deps.store, userId, routine, at);
    if (ask && (level === "track" || level === "commit")) {
      kind = "wake";
      if (!ask.excused) minutesLate = Math.floor((at.getTime() - wakeMs) / MINUTE_MS);
    }
  }
  if (kind) await publishCheckin(deps, userId, routineId, date, { kind, at, minutesLate });
  deps.store.putCheckin(userId, routineId, date, at.toISOString());
  const judged = await judge.readSettings(userId).catch(() => undefined);
  const judgedRoutine = judged && buildStarterRoutines(judged).find((r) => r.id === routineId);
  if (judged && judgedRoutine) {
    if (routineId === "wake") await emitWakeMissedIfDue(deps, userId, judged, date, at);
    else {
      // The day of the check-in, which a late tap on an earlier button is not `p`.
      const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
      await emitMissedIfDue(deps, userId, judged, judgedRoutine, { y, mo, d }, at);
    }
  }
  return { recorded: true };
}

/** The user routines asked about lately; a time-zone change can move the dates by one. */
async function runCustomMissedForUser(
  deps: RoutineDeps,
  userId: string,
  raw: Record<string, unknown>,
  now: Date,
): Promise<void> {
  for (const def of deps.customRoutines?.(userId) ?? []) {
    for (const offset of [-2, -1, 0, 1]) {
      const date = dateAround(now, raw, offset);
      await emitCustomMissedIfDue(deps, userId, raw, def, date, now);
    }
  }
}

/**
 * For every committed routine with a window (the meals) using the button method: when the window
 * end plus the routine's grace passed with no check-in, or the check-in came after it, emits the
 * fault once per routine and day. A wake-up is judged by the I-am-up button that was sent, a user routine
 * by the question that was sent. Scans today and the previous local day, so downtime or midnight
 * loses nothing. `now` is a parameter.
 */
export async function runMissedCheckinsForUser(
  deps: RoutineDeps,
  userId: string,
  now: Date,
): Promise<void> {
  const raw = await deps.readSettings(userId);
  const today = zoneParts(now.getTime(), zoneSetting(raw["calendar.time_zone"]));
  const seenId = (routineId: string, day: { y: number; mo: number; d: number }) =>
    `routine-commit-seen-${userId}-${routineId}-${dateOf(day)}`;
  await runCustomMissedForUser(deps, userId, raw, now);
  for (const day of [previousDay(today), today]) {
    await emitWakeMissedIfDue(deps, userId, raw, dateOf(day), now);
    for (const r of buildStarterRoutines(raw)) {
      // Yesterday is scanned only if the routine was seen at commit that day, so raising a routine
      // to commit today does not blame the days before.
      if (day !== today && !deps.store.hasReminded(userId, seenId(r.id, day))) continue;
      if (day === today && r.window && effectiveLevel(deps.store, userId, r, now) === "commit") {
        const zone = zoneSetting(raw["calendar.time_zone"]);
        const [fh, fm] = r.window.from.split(":").map(Number) as [number, number];
        const [h, m] = r.window.to.split(":").map(Number) as [number, number];
        const startMs = zonedInstant(day.y, day.mo, day.d, fh, fm, zone);
        if (
          resolveCommitSettings(raw, r.id, startMs).method === "button" &&
          now.getTime() < zonedInstant(day.y, day.mo, day.d, h, m, zone)
        ) {
          deps.store.markReminded(userId, openId(userId, r, dateOf(day)));
        }
      }
      await emitMissedIfDue(deps, userId, raw, r, day, now);
      if (day === today && effectiveLevel(deps.store, userId, r, now) === "commit") {
        deps.store.markReminded(userId, seenId(r.id, day));
      }
    }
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
