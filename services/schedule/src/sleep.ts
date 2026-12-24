import { isPastGrace } from "./checkin-lateness";
import type { EventEnvelope } from "@my-wife/contracts";
import { RoutineLevelSchema, SETTINGS, type SleepNightStateSchema } from "@my-wife/contracts";
import type { PlanDeps } from "./plan";
import { wakeTimeOf } from "./routine-blocks";
import { committedAfter, resolveCommitSettings } from "./routine-commit";
import { resolveRoutineLevel, type RoutineLevel } from "./routines";
import { zoneParts, zoneSetting, zonedInstant } from "./review";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A night first seen later than this after bedtime is ignored; the next night takes over. */
export const NIGHT_SPAN_MS = 12 * 60 * MINUTE_MS;
/** With no lead the reminder is due at bedtime itself; the job may tick this much later. */
const BEDTIME_TICK_GRACE_MS = 5 * MINUTE_MS;
/**
 * Web activity "continues" while no more than this passes between two reports (spec 22 section 3).
 * A technical constant, not a setting.
 */
const ACTIVITY_GAP_MS = 5 * MINUTE_MS;

export type SleepNightState = ReturnType<typeof SleepNightStateSchema.parse>;

/**
 * One night of the `sleep_night` state machine (spec 22 section 3), keyed by the bedtime date. A
 * date has two nights when the bedtime moves from after midnight to before it (#1735).
 */
export interface SleepNight {
  userId: string;
  /** Local date (user's time zone) on which the bedtime falls. */
  nightDate: string;
  /** Set on the second night of a date: another evening than the one of the first (#1735). */
  second?: boolean;
  state: SleepNightState;
  /** UTC ISO time of the bedtime. */
  bedtimeAt: string;
  /** Set once the reminder was announced. */
  remindedAt: string | null;
  /** UTC ISO time of the first web activity after bedtime, when the soft `late_night` label was set. */
  lateNightLabelledAt?: string | null;
  /** Set once `routine.late_detected` (`bedtime_missed`) was emitted for the night. */
  bedtimeMissedAt?: string | null;
}

/** Unbroken web activity of one user, over all tabs and devices. */
export interface ActivityRun {
  startMs: number;
  lastMs: number;
  /** First report past the deadline of a night, kept in case the fault has to be retried. */
  firstLate?: { nightKey: string; atMs: number };
}

/** The run that the report at `atMs` belongs to: the previous one, unless there was a gap. */
export function extendActivityRun(run: ActivityRun | undefined, atMs: number): ActivityRun {
  if (!run || Math.abs(atMs - run.lastMs) > ACTIVITY_GAP_MS) {
    return { startMs: atMs, lastMs: atMs };
  }
  return { ...run, startMs: Math.min(run.startMs, atMs), lastMs: Math.max(run.lastMs, atMs) };
}

/**
 * Port: the Drizzle store replaces the in-memory one without touching the logic below. Nights are
 * stored under `sleepNightKey`.
 */
export interface SleepStore {
  get(userId: string, key: string): SleepNight | undefined;
  put(night: SleepNight): void;
}

const secondKey = (nightDate: string) => `${nightDate}#2`;

export const sleepNightKey = (night: SleepNight): string =>
  night.second ? secondKey(night.nightDate) : night.nightDate;

/** The nights whose bedtime falls on `nightDate`, the first stored first. */
export function nightsOn(store: SleepStore, userId: string, nightDate: string): SleepNight[] {
  return [store.get(userId, nightDate), store.get(userId, secondKey(nightDate))].filter(
    (night): night is SleepNight => night !== undefined,
  );
}

/** Event ids name a night by its date; the second night of a date needs ids of its own. */
const nightRef = (night: SleepNight) =>
  `${night.userId}-${night.nightDate}${night.second ? "-2" : ""}`;

export function createMemorySleepStore(): SleepStore {
  const nights = new Map<string, SleepNight>();
  const key = (u: string, d: string) => `${u}|${d}`;
  return {
    get: (u, d) => nights.get(key(u, d)),
    put: (n) => void nights.set(key(n.userId, sleepNightKey(n)), n),
  };
}

export interface SleepDeps {
  plan: PlanDeps;
  store: SleepStore;
  /** Current activity run per user. Held in memory only: a run lost in a restart proves nothing. */
  activityRuns: Map<string, ActivityRun>;
  readSettings: (userId: string) => Promise<Record<string, unknown>>;
  /** Level of the sleep routine in force at `at` (a pending lowering keeps `commit`). */
  levelOf?: (userId: string, raw: Record<string, unknown>, at: Date) => RoutineLevel;
}

interface SleepSettings {
  active: boolean;
  hour: number;
  minute: number;
  leadMinutes: number;
  zone: string;
}

/** Invalid or missing values fall back to the registry defaults. */
function sleepSettings(raw: Record<string, unknown>): SleepSettings {
  const level = RoutineLevelSchema.safeParse(raw["routine.sleep.level"]);
  const levelValue = level.success ? level.data : SETTINGS["routine.sleep.level"].default;
  const start = raw["routine.sleep.start"];
  const startValue =
    typeof start === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(start)
      ? start
      : (SETTINGS["routine.sleep.start"].default as string);
  const lead = raw["routine.bedtime_lead_minutes"];
  const leadValue =
    typeof lead === "number" && Number.isInteger(lead) && lead >= 0
      ? lead
      : (SETTINGS["routine.bedtime_lead_minutes"].default as number);
  const [hour, minute] = startValue.split(":").map(Number) as [number, number];
  return {
    active: levelValue !== "off",
    hour,
    minute,
    leadMinutes: leadValue,
    zone: zoneSetting(raw["calendar.time_zone"]),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * Moves the nights of one user forward at `now`. Idle goes to `winddown` and on to
 * `bedtime_reminded` once the lead time before bedtime is reached (announcing the reminder);
 * `bedtime_reminded` goes to `sleeping` at bedtime. The state is saved only after the
 * announcement succeeds, so a failed publish is retried by the next run.
 */
export async function runSleepForUser(deps: SleepDeps, userId: string, now: Date): Promise<void> {
  const s = sleepSettings(await deps.readSettings(userId));
  if (!s.active) return;
  const nowMs = now.getTime();
  const today = zoneParts(nowMs, s.zone);
  // Bedtimes of yesterday, today and tomorrow cover a bedtime after local midnight.
  for (const offset of [-1, 0, 1]) {
    const day = new Date(Date.UTC(today.y, today.mo - 1, today.d) + offset * DAY_MS);
    const y = day.getUTCFullYear();
    const mo = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    const nightDate = `${y}-${pad(mo)}-${pad(d)}`;
    const bedtimeMs = zonedInstant(y, mo, d, s.hour, s.minute, s.zone);
    const reminderMs = bedtimeMs - s.leadMinutes * MINUTE_MS;
    if (nowMs < reminderMs || nowMs >= bedtimeMs + NIGHT_SPAN_MS) continue;

    // A stored night keeps its bedtime through a small edit. One further off than a night lasts
    // is the night of another evening.
    const stored = nightsOn(deps.store, userId, nightDate);
    const same = stored.find((n) => Math.abs(Date.parse(n.bedtimeAt) - bedtimeMs) <= NIGHT_SPAN_MS);
    if (!same && stored.length > 1) continue;
    const night: SleepNight = same ?? {
      userId,
      nightDate,
      ...(stored.length > 0 ? { second: true } : {}),
      state: "idle",
      bedtimeAt: new Date(bedtimeMs).toISOString(),
      remindedAt: null,
    };
    if (night.state === "idle" || night.state === "winddown") {
      // Reached the lead time: remind, unless bedtime has already passed (nothing to prepare).
      const remindUntilMs = s.leadMinutes === 0 ? bedtimeMs + BEDTIME_TICK_GRACE_MS : bedtimeMs;
      if (nowMs < remindUntilMs) {
        await deps.plan.publish(reminderEvent(deps.plan, night, reminderMs, s.leadMinutes, s));
        night.state = "bedtime_reminded";
        night.remindedAt = now.toISOString();
      } else {
        night.state = "sleeping";
      }
    }
    if (night.state === "bedtime_reminded" && nowMs >= bedtimeMs) night.state = "sleeping";
    deps.store.put(night);
  }
}

function reminderEvent(
  plan: PlanDeps,
  night: SleepNight,
  dueMs: number,
  leadMinutes: number,
  s: SleepSettings,
): EventEnvelope {
  return {
    id: `routine-bedtime-reminder-${nightRef(night)}`,
    type: "routine.reminder_due",
    occurredAt: plan.now().toISOString(),
    userId: night.userId,
    schemaVersion: 1,
    payload: {
      routine: "sleep",
      dueAt: new Date(dueMs).toISOString(),
      messageKey: leadMinutes === 0 ? "routine.bedtime_now_reminder" : "routine.bedtime_reminder",
      params: { minutes: leadMinutes, bedtime: `${pad(s.hour)}:${pad(s.minute)}` },
    },
  } as EventEnvelope;
}

/** Quick reasons offered with the late-night label (locale keys `routine.late_night.reason.<id>`). */
export const LATE_NIGHT_QUICK_REASONS = ["urgent_work", "cannot_sleep"] as const;

export interface LateNightResult {
  labelled: boolean;
  label: "late_night" | null;
  quickReasons: readonly string[];
}

/**
 * Web activity at `at` (spec 22 section 3, `sleeping` row). After bedtime the night gets the soft
 * `late_night` label and one reminder, however often activity repeats. It is informational: no
 * fault event is ever emitted from here. `at` is a parameter; the system clock is not read.
 */
export async function recordWebActivity(
  deps: SleepDeps,
  userId: string,
  at: Date,
): Promise<LateNightResult> {
  const none: LateNightResult = { labelled: false, label: null, quickReasons: [] };
  // Every report counts towards the run, also one before bedtime.
  const run = extendActivityRun(deps.activityRuns.get(userId), at.getTime());
  deps.activityRuns.set(userId, run);
  const raw = await deps.readSettings(userId);
  const s = sleepSettings(raw);
  if (!s.active) return none;
  // Bring the machine up to `at` first, so activity right after bedtime is not missed.
  await runSleepForUser(deps, userId, at);
  const atMs = at.getTime();
  const today = zoneParts(atMs, s.zone);
  for (const offset of [-1, 0, 1]) {
    const day = new Date(Date.UTC(today.y, today.mo - 1, today.d) + offset * DAY_MS);
    const nightDate = `${day.getUTCFullYear()}-${pad(day.getUTCMonth() + 1)}-${pad(day.getUTCDate())}`;
    const night = nightsOn(deps.store, userId, nightDate).find((n) => {
      const bedtimeMs = Date.parse(n.bedtimeAt);
      const endMs = nightEndMs(raw, n.nightDate, bedtimeMs, s.zone);
      return n.state === "sleeping" && atMs >= bedtimeMs && atMs < endMs;
    });
    if (!night) continue;
    if (!night.lateNightLabelledAt) {
      await deps.plan.publish(lateNightReminderEvent(deps.plan, night, at));
      night.lateNightLabelledAt = at.toISOString();
      deps.store.put(night);
    }
    await detectBedtimeMissed(deps, raw, night, run, at);
    return { labelled: true, label: "late_night", quickReasons: LATE_NIGHT_QUICK_REASONS };
  }
  return none;
}

/**
 * At `commit` with the `web_activity` method, activity that continues past bedtime plus the
 * routine's grace is the hard fact: emits `routine.late_detected` (`bedtime_missed`) once per
 * night (spec 22 section 3). The run must have started by the deadline. Its reports are at most
 * ACTIVITY_GAP_MS apart, so it then also has one at most that long before bedtime or later.
 */
async function detectBedtimeMissed(
  deps: SleepDeps,
  raw: Record<string, unknown>,
  night: SleepNight,
  run: ActivityRun,
  at: Date,
): Promise<void> {
  const level = deps.levelOf
    ? deps.levelOf(night.userId, raw, at)
    : resolveRoutineLevel(raw, "sleep", "routine.sleep.level");
  if (level !== "commit" || night.bedtimeMissedAt) return;
  const bedtimeMs = new Date(night.bedtimeAt).getTime();
  const c = resolveCommitSettings(raw, "sleep", bedtimeMs);
  if (c.method !== "web_activity") return;
  const deadlineMs = bedtimeMs + c.graceMinutes * MINUTE_MS;
  const late = isPastGrace(bedtimeMs, at.getTime(), c.graceMinutes);
  if (!late || run.startMs > deadlineMs || committedAfter(raw, "sleep", deadlineMs)) return;
  // Raised to `commit` after this bedtime, even inside the grace: nothing was promised tonight.
  const since = raw["routine.committed_since.sleep"];
  if (typeof since === "string" && Date.parse(since) > bedtimeMs) return;
  if (run.firstLate?.nightKey !== sleepNightKey(night)) {
    run.firstLate = { nightKey: sleepNightKey(night), atMs: at.getTime() };
  }
  const lateAt = new Date(run.firstLate.atMs);
  await deps.plan.publish({
    id: `routine-bedtime-missed-${nightRef(night)}`,
    type: "routine.late_detected",
    occurredAt: deps.plan.now().toISOString(),
    userId: night.userId,
    schemaVersion: 1,
    payload: {
      routine: "sleep",
      faultType: c.faultType,
      occurredAt: lateAt.toISOString(),
      minutesLate: Math.floor((lateAt.getTime() - bedtimeMs) / MINUTE_MS),
      weight: c.weight,
    },
  } as EventEnvelope);
  night.bedtimeMissedAt = lateAt.toISOString();
  deps.store.put(night);
}

/** The end of the night of `nightDate`: its wake time, at most a night's length after bedtime. */
export function nightEndMs(
  raw: Record<string, unknown>,
  nightDate: string,
  bedtimeMs: number,
  zone: string,
): number {
  return Math.min(wakeAfter(raw, nightDate, bedtimeMs, zone), bedtimeMs + NIGHT_SPAN_MS);
}

/** First wake time (UTC ms) after the bedtime; the weekend profile applies to the wake day. */
function wakeAfter(
  raw: Record<string, unknown>,
  nightDate: string,
  bedtimeMs: number,
  zone: string,
): number {
  const [y, mo, d] = nightDate.split("-").map(Number) as [number, number, number];
  for (const offset of [0, 1]) {
    const day = new Date(Date.UTC(y, mo - 1, d) + offset * DAY_MS);
    const isoDay = `${day.getUTCFullYear()}-${pad(day.getUTCMonth() + 1)}-${pad(day.getUTCDate())}`;
    const [h, m] = wakeTimeOf(raw, isoDay).split(":").map(Number) as [number, number];
    const wakeMs = zonedInstant(
      day.getUTCFullYear(),
      day.getUTCMonth() + 1,
      day.getUTCDate(),
      h,
      m,
      zone,
    );
    if (wakeMs > bedtimeMs) return wakeMs;
  }
  return bedtimeMs + NIGHT_SPAN_MS;
}

function lateNightReminderEvent(plan: PlanDeps, night: SleepNight, at: Date): EventEnvelope {
  return {
    id: `routine-late-night-${nightRef(night)}`,
    type: "routine.reminder_due",
    occurredAt: plan.now().toISOString(),
    userId: night.userId,
    schemaVersion: 1,
    payload: {
      routine: "sleep",
      dueAt: at.toISOString(),
      messageKey: "routine.late_night_reminder",
      params: {},
    },
  } as EventEnvelope;
}

/**
 * Idempotent job over every user with a plan. `now` is a parameter; this code never reads the
 * system clock. A user whose settings or publish fail is reported and retried next run.
 */
export async function runSleepJob(
  deps: SleepDeps,
  now: Date,
): Promise<{ checked: number; failed: string[] }> {
  const users = [...new Set(deps.plan.store.allWeeks().map((w) => w.userId))];
  const failed: string[] = [];
  for (const userId of users) {
    try {
      await runSleepForUser(deps, userId, now);
    } catch {
      failed.push(userId);
    }
  }
  return { checked: users.length, failed };
}
