import { overlapsOutage, type Outage } from "./outages";
import { isPastGrace } from "./checkin-lateness";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import type { PlanDeps, PlanStore, PlanWeek } from "./plan";
import { workedMs, type SessionStore } from "./sessions";
import { isWakeNeutral, photoChallengeOf } from "./wake";
import type { WakeStore } from "./wake";
import type { WakeAsk } from "./routines";
import {
  chooseReviewNotes,
  countCleanWeekStreak,
  type BlockFact,
  type TimelineFacts,
  type WakeDayFact,
} from "./review-notes";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

interface FaultRow {
  userId: string;
  faultId: string;
  type: string;
  points: number;
  occurredAt: string;
  waived: boolean;
}
interface OverspendRow {
  userId: string;
  eventId: string;
  occurredAt: string;
  cycleId: string;
  weekIndex: number;
  categoryId: string;
  weeklyLimitVnd: number;
  spentVnd: number;
  excessVnd: number;
}

interface TxnRow {
  userId: string;
  transactionId: string;
  occurredAt: string;
  amountVnd: number;
}

/** Port: copies of the rules and budget ledgers that the review is built from. */
export interface LedgerStore {
  addFault(row: FaultRow): void;
  waiveFault(userId: string, faultId: string): void;
  addOverspend(row: OverspendRow): void;
  addTxn(row: TxnRow): void;
  setCycleFirstDay(userId: string, cycleId: string, firstDay: string): void;
  cycleFirstDay(userId: string, cycleId: string): string | undefined;
  cycleFirstDays(userId: string): string[];
  txns(userId: string): TxnRow[];
  faults(userId: string): FaultRow[];
  overspends(userId: string): OverspendRow[];
}

export function createMemoryLedgerStore(): LedgerStore {
  const faults = new Map<string, FaultRow>();
  const waivedEarly = new Set<string>();
  const spends = new Map<string, OverspendRow>();
  const txns = new Map<string, TxnRow>();
  const cycles = new Map<string, string>();
  const cyclesOfUser = new Map<string, Map<string, string>>();
  const key = (userId: string, id: string) => `${userId}:${id}`;
  return {
    addFault: (r) => {
      const k = key(r.userId, r.faultId);
      if (!faults.has(k)) faults.set(k, { ...r, waived: r.waived || waivedEarly.has(k) });
    },
    waiveFault: (userId, faultId) => {
      const k = key(userId, faultId);
      const row = faults.get(k);
      if (row) row.waived = true;
      else waivedEarly.add(k);
    },
    addOverspend: (r) => {
      const k = key(r.userId, r.eventId);
      if (!spends.has(k)) spends.set(k, r);
    },
    addTxn: (r) => {
      const k = key(r.userId, r.transactionId);
      if (!txns.has(k)) txns.set(k, r);
    },
    setCycleFirstDay: (userId, cycleId, firstDay) => {
      cycles.set(key(userId, cycleId), firstDay);
      const own = cyclesOfUser.get(userId) ?? new Map<string, string>();
      own.set(cycleId, firstDay);
      cyclesOfUser.set(userId, own);
    },
    cycleFirstDay: (userId, cycleId) => cycles.get(key(userId, cycleId)),
    cycleFirstDays: (userId) => [...(cyclesOfUser.get(userId)?.values() ?? [])],
    txns: (userId) => [...txns.values()].filter((r) => r.userId === userId),
    faults: (userId) => [...faults.values()].filter((r) => r.userId === userId),
    overspends: (userId) => [...spends.values()].filter((r) => r.userId === userId),
  };
}

/** Stores the ledger events the review needs; returns whether the event was one of them. */
export function recordLedgerEvent(store: LedgerStore, event: EventEnvelope): boolean {
  switch (event.type) {
    case "fault.recorded": {
      const p = (event as EventEnvelope<"fault.recorded">).payload;
      store.addFault({
        userId: event.userId,
        faultId: p.faultId,
        type: p.type,
        points: p.points,
        occurredAt: p.occurredAt,
        waived: false,
      });
      return true;
    }
    case "fault.final": {
      // A final fault that was accepted on review or waived by the system leaves the totals.
      const p = (event as EventEnvelope<"fault.final">).payload;
      if (p.outcome === "accepted" || p.outcome === "waived_system") {
        store.waiveFault(event.userId, p.faultId);
      }
      return true;
    }
    case "overspend.detected": {
      const p = (event as EventEnvelope<"overspend.detected">).payload;
      store.addOverspend({
        userId: event.userId,
        eventId: event.id,
        occurredAt: event.occurredAt,
        cycleId: p.cycleId,
        weekIndex: p.weekIndex,
        categoryId: p.categoryId,
        weeklyLimitVnd: p.weeklyLimitVnd,
        spentVnd: p.spentVnd,
        excessVnd: p.excessVnd,
      });
      return true;
    }
    case "cycle.opened": {
      const p = (event as EventEnvelope<"cycle.opened">).payload;
      store.setCycleFirstDay(event.userId, p.cycleId, p.firstDay);
      return true;
    }
    case "txn.recorded": {
      // Only categorised money that left an account counts as spending; adjustments are not applied yet.
      const p = (event as EventEnvelope<"txn.recorded">).payload;
      if (p.direction !== "out" || p.categoryId === null) return false;
      store.addTxn({
        userId: event.userId,
        transactionId: p.transactionId,
        occurredAt: event.occurredAt,
        amountVnd: p.amountVnd,
      });
      return true;
    }
    default:
      return false;
  }
}

const weekStart = (w: PlanWeek) => Date.parse(`${w.firstDay}T00:00:00Z`);
const weekEnd = (w: PlanWeek) => weekStart(w) + WEEK_DAYS * DAY_MS;

function reviewSetting(raw: unknown): { weekday: string; time: string } {
  const def = SETTINGS["schedule.weekly_review_time"].default as { weekday: string; time: string };
  const v = raw as { weekday?: unknown; time?: unknown } | undefined;
  const weekday =
    typeof v?.weekday === "string" && WEEKDAYS.includes(v.weekday) ? v.weekday : def.weekday;
  const time =
    typeof v?.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.time) ? v.time : def.time;
  return { weekday, time };
}

const zoneFormats = new Map<string, Intl.DateTimeFormat>();
export function zoneParts(at: number, zone: string) {
  let f = zoneFormats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "long",
    });
    zoneFormats.set(zone, f);
  }
  const o: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(at))) o[p.type] = p.value;
  return {
    y: Number(o.year),
    mo: Number(o.month),
    d: Number(o.day),
    weekday: String(o.weekday).toLowerCase(),
  };
}

/** UTC instant of local wall time `h:m` on a local date of `zone` (fixed-offset search). */
export function zonedInstant(y: number, mo: number, d: number, h: number, m: number, zone: string) {
  const guess = Date.UTC(y, mo - 1, d, h, m);
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(new Date(guess));
  const o: Record<string, number> = {};
  for (const x of p) if (x.type !== "literal") o[x.type] = Number(x.value);
  const asLocal = Date.UTC(o.year!, o.month! - 1, o.day!, o.hour!, o.minute!);
  return guess - (asLocal - guess);
}

export function zoneSetting(raw: unknown): string {
  const def = SETTINGS["calendar.time_zone"].default as string;
  if (typeof raw !== "string") return def;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw });
    return raw;
  } catch {
    return def;
  }
}

/**
 * The review is generated when the week closes (spec 20 section 2). When the user's review
 * weekday is the local day the week closes, it waits for the review time of that day instead,
 * so a user who reviews on the closing day gets it at their chosen time; otherwise it is due at
 * the close. Evaluated in the user's time zone.
 */
export function reviewDueAt(week: PlanWeek, raw: unknown, zoneRaw?: unknown): Date {
  const { weekday, time } = reviewSetting(raw);
  const zone = zoneSetting(zoneRaw);
  const end = weekEnd(week);
  const local = zoneParts(end, zone);
  if (local.weekday !== weekday) return new Date(end);
  const [h, m] = time.split(":").map(Number) as [number, number];
  return new Date(Math.max(end, zonedInstant(local.y, local.mo, local.d, h, m, zone)));
}

/**
 * Announces `review.ready` once per week. Only weeks whose `week.closed` was already announced
 * qualify, so the review can never come first; a failed publish is retried by the next run.
 */
export async function runReviewJob(
  deps: PlanDeps,
  readSettings: (userId: string) => Promise<Record<string, unknown>>,
): Promise<{ ready: string[]; failed: string[] }> {
  const result = { ready: [] as string[], failed: [] as string[] };
  const nowMs = deps.now().getTime();
  for (const week of deps.store.allWeeks()) {
    if (!week.closedAnnounced || week.reviewAnnounced) continue;
    const settings = await readSettings(week.userId).catch(() => undefined);
    if (!settings) {
      result.failed.push(week.id);
      continue;
    }
    if (
      nowMs <
      reviewDueAt(
        week,
        settings["schedule.weekly_review_time"],
        settings["calendar.time_zone"],
      ).getTime()
    )
      continue;
    if (week.reviewAnnounced) continue; // claimed while the settings were being read
    week.reviewAnnounced = true;
    try {
      await deps.publish({
        id: `review-ready-${week.id}`,
        type: "review.ready",
        occurredAt: deps.now().toISOString(),
        userId: week.userId,
        schemaVersion: 1,
        payload: { weekId: week.id, firstDay: week.firstDay },
      } as EventEnvelope);
      result.ready.push(week.id);
    } catch {
      week.reviewAnnounced = false;
      result.failed.push(week.id);
    }
  }
  return result;
}

/**
 * An overspend names its cycle and the week index inside it. The cycle first day comes from
 * `cycle.opened`, so the week is the one starting `(weekIndex - 1)` weeks after it. Without that
 * event the overspend is not attributed (and does not show) until the cycle is known.
 */
function overspendFirstDay(ledgers: LedgerStore, row: OverspendRow): string | undefined {
  const first = ledgers.cycleFirstDay(row.userId, row.cycleId);
  if (!first) return undefined;
  const at = Date.parse(`${first}T00:00:00Z`) + (row.weekIndex - 1) * WEEK_DAYS * DAY_MS;
  return new Date(at).toISOString().slice(0, 10);
}

/**
 * Thresholds of the duration suggestion. No registry setting exists yet (ADR pending), so they
 * are injected options with these defaults; they are never read as constants elsewhere.
 */
export interface ReviewOverrunOptions {
  /** A task overran when its actual time exceeds the estimate by more than this percent. */
  tolerancePercent: number;
  /** The suggestion appears when at least this many measured tasks overran. */
  minOverranTasks: number;
}
export const DEFAULT_REVIEW_OVERRUN: ReviewOverrunOptions = {
  tolerancePercent: 20,
  minOverranTasks: 2,
};

const MINUTE_MS = 60_000;
/** Fault types that count as "late" in the review: a late block start or a late wake-up. */
const LATE_FAULT_TYPES = ["late_start", "wake_late"];

/** The seven local-independent dates of the week, in order (UTC date strings of `firstDay`). */
const weekDays = (w: PlanWeek) =>
  new Set(
    Array.from({ length: WEEK_DAYS }, (_, i) =>
      new Date(weekStart(w) + i * DAY_MS).toISOString().slice(0, 10),
    ),
  );

/** What the timeline notes need beyond the plan: the clock, the zone and the wake store. */
export interface ReviewClock {
  now: Date;
  zone: string;
  wake?: WakeStore;
  /** The I-am-up button of a local day and its check-in, for mornings without a photo. */
  wakeButton?: (day: string) => { ask: WakeAsk; checkinAt: string | undefined } | undefined;
  /** `monitor.late_start_grace_minutes`. */
  lateGraceMinutes: number;
  /** A wake-up that overlaps one is not counted unless it was on time. */
  outages?: readonly Outage[];
  /** The wake routine's grace; a challenge keeps the one in force when it was sent. */
  wakeGraceMinutes: number;
  /** Stretches when wake-up was not tracked (ISO, UTC); their days are not counted. */
  wakeUntracked?: readonly { from: string; to: string }[];
}

const untrackedAt = (clock: ReviewClock, ms: number) =>
  clock.wakeUntracked?.some((s) => ms >= Date.parse(s.from) && ms < Date.parse(s.to)) ?? false;

/** Hard facts of the days so far: wake check-ins and the start of every task block. */
function timelineFacts(
  week: PlanWeek,
  days: Set<string>,
  tasks: PlanStore["tasksOn"] extends (u: string, d: string) => infer R ? R : never,
  ended: { taskId: string; startedAt: string }[],
  clock: ReviewClock,
): TimelineFacts {
  const nowMs = clock.now.getTime();
  const p = zoneParts(nowMs, clock.zone);
  const pad = (n: number) => String(n).padStart(2, "0");
  const today = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
  const wakeDays: WakeDayFact[] = [];
  for (const day of [...days].sort()) {
    const c =
      day <= today && clock.wake ? photoChallengeOf(clock.wake, week.userId, day) : undefined;
    if (!c) {
      const button = day <= today ? clock.wakeButton?.(day) : undefined;
      if (!button) continue;
      const { ask, checkinAt } = button;
      const deadlineMs = Date.parse(ask.wakeAt) + ask.graceMinutes * MINUTE_MS;
      // No press yet is not a miss before the deadline, and never one for a late message.
      const late = (ms: number) => isPastGrace(Date.parse(ask.wakeAt), ms, ask.graceMinutes);
      if (!checkinAt && (ask.excused || !late(nowMs))) continue;
      if (untrackedAt(clock, deadlineMs)) continue;
      const onTime =
        ask.excused ||
        (checkinAt !== undefined && checkinAt !== null && !late(Date.parse(checkinAt)));
      if (!onTime && overlapsOutage(clock.outages, Date.parse(ask.wakeAt), deadlineMs)) continue;
      wakeDays.push({ day, onTime });
      continue;
    }
    if (isWakeNeutral(c)) continue;
    // A photo still awaited inside its window is not a miss yet.
    const grace = c.graceMinutes ?? clock.wakeGraceMinutes;
    const late = (ms: number) => isPastGrace(Date.parse(c.wakeAt), ms, grace);
    if (c.state === "sent" && (Date.parse(c.windowEndsAt) > nowMs || !late(nowMs))) continue;
    const deadlineMs = Date.parse(c.wakeAt) + grace * MINUTE_MS;
    if (untrackedAt(clock, deadlineMs)) continue;
    const passedInTime =
      c.state === "graded" &&
      c.grade === "pass" &&
      !!c.receivedAt &&
      !late(Date.parse(c.receivedAt));
    if (!passedInTime && overlapsOutage(clock.outages, Date.parse(c.wakeAt), deadlineMs)) continue;
    wakeDays.push({
      day,
      onTime:
        c.grade === "pass" &&
        (c.excused === true || (c.receivedAt !== null && !late(Date.parse(c.receivedAt)))),
    });
  }
  const blocks: BlockFact[] = [];
  for (const t of tasks) {
    if (!t.window || t.state === "cancelled" || t.day > today) continue;
    const [y, mo, d] = t.day.split("-").map(Number) as [number, number, number];
    const startMs = zonedInstant(
      y,
      mo,
      d,
      Number(t.window.start.slice(0, 2)),
      Number(t.window.start.slice(3)),
      clock.zone,
    );
    if (startMs > nowMs) continue;
    const starts = ended.filter((x) => x.taskId === t.id).map((x) => Date.parse(x.startedAt));
    const lateMinutes =
      starts.length === 0
        ? 0
        : Math.max(0, Math.floor((Math.min(...starts) - startMs) / MINUTE_MS));
    blocks.push({ title: t.title, day: t.day, done: t.state === "done", lateMinutes });
  }
  return { today, lateGraceMinutes: clock.lateGraceMinutes, wakeDays, blocks };
}

/** Every number is computed from the stored plan and ledgers; nothing is an LLM figure. */
export function buildReview(
  store: PlanStore,
  ledgers: LedgerStore,
  week: PlanWeek,
  sessions?: SessionStore,
  overrunOptions?: Partial<ReviewOverrunOptions>,
  /** Fault scale maximum from the `fault.week_scale_max` setting (the caller reads it). */
  scaleMax: number = SETTINGS["fault.week_scale_max"].default,
  /** Without a clock the timeline notes (wake, block streak, late blocks) are not chosen. */
  clock?: ReviewClock,
) {
  const opts = { ...DEFAULT_REVIEW_OVERRUN, ...overrunOptions };
  const days = weekDays(week);
  const tasks = [...days]
    .flatMap((d) => store.tasksOn(week.userId, d))
    .filter((t) => t.state !== "cancelled");
  const completed = tasks.filter((t) => t.state === "done");
  const faults = ledgers
    .faults(week.userId)
    .filter((f) => !f.waived && days.has(new Date(f.occurredAt).toISOString().slice(0, 10)));
  const overspent = ledgers
    .overspends(week.userId)
    .filter((o) => overspendFirstDay(ledgers, o) === week.firstDay);
  const outgoing = ledgers
    .txns(week.userId)
    .filter((t) => days.has(new Date(t.occurredAt).toISOString().slice(0, 10)));
  // Actual time is the sum of the task's ended sessions; tasks without any are not measured.
  const ended = (sessions?.all() ?? []).filter((x) => x.userId === week.userId && x.endedAt);
  const measuredTasks = completed.flatMap((t) => {
    const mine = ended.filter((x) => x.taskId === t.id);
    if (mine.length === 0 || t.estimatedMinutes <= 0) return [];
    const ms = mine.reduce((a, x) => a + workedMs(x), 0);
    const actualMinutes = Math.round(ms / MINUTE_MS);
    return [{ taskId: t.id, title: t.title, estimatedMinutes: t.estimatedMinutes, actualMinutes }];
  });
  const overranTasks = measuredTasks
    .filter((t) => t.actualMinutes * 100 > t.estimatedMinutes * (100 + opts.tolerancePercent))
    .map((t) => ({ ...t, suggestedMinutes: t.actualMinutes }));
  const suggestions =
    overranTasks.length > 0 && overranTasks.length >= opts.minOverranTasks
      ? [
          {
            kind: "adjust_durations" as const,
            /** Advice only; nothing is changed or penalised because of it. */
            informational: true as const,
            messageKey: "schedule.review.suggest_adjust_durations",
            overranCount: overranTasks.length,
            tasks: overranTasks,
          },
        ]
      : [];
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const faultPoints = sum(faults.map((f) => f.points));
  const dayOf = (iso: string) => new Date(iso).toISOString().slice(0, 10);
  const perDay = [...days].map((day) => {
    const mine = tasks.filter((t) => t.day === day);
    return { day, planned: mine.length, completed: mine.filter((t) => t.state === "done").length };
  });
  const lateCount = faults.filter((f) => LATE_FAULT_TYPES.includes(f.type)).length;
  const focusMs = sum(ended.filter((x) => days.has(dayOf(x.startedAt))).map(workedMs));
  const streakWeeks = store
    .allWeeks()
    .filter((w) => w.userId === week.userId)
    .map((w) => ({
      firstDay: w.firstDay,
      closed: w.closedAnnounced,
      points: sum(
        ledgers
          .faults(w.userId)
          .filter((f) => !f.waived && weekDays(w).has(dayOf(f.occurredAt)))
          .map((f) => f.points),
      ),
    }));
  const cleanWeekStreak = countCleanWeekStreak(week.firstDay, week.closedAnnounced, streakWeeks);
  const notes = chooseReviewNotes({
    timeline: clock ? timelineFacts(week, days, tasks, ended, clock) : undefined,
    open: !week.closedAnnounced,
    planned: tasks.length,
    completed: completed.length,
    openTasks: tasks.filter((t) => t.state === "planned" || t.state === "in_progress").length,
    carried: tasks.filter((t) => t.state === "carried").length,
    lateCount,
    faultPoints,
    scaleMax,
    cleanWeekStreak,
    overspentExcessVnd: sum(overspent.map((o) => o.excessVnd)),
    overranCount: overranTasks.length,
  });
  return {
    weekId: week.id,
    firstDay: week.firstDay,
    open: !week.closedAnnounced,
    late: { count: lateCount },
    focus: { minutes: Math.round(focusMs / MINUTE_MS) },
    notes,
    tasks: {
      perDay,
      planned: tasks.length,
      completed: completed.length,
      carried: tasks.filter((t) => t.state === "carried").length,
      open: tasks.filter((t) => t.state === "planned" || t.state === "in_progress").length,
      completedTasks: completed.map((t) => ({ id: t.id, title: t.title, day: t.day })),
    },
    estimates: {
      measured: measuredTasks.length,
      overran: overranTasks.length,
      estimatedMinutes: sum(measuredTasks.map((t) => t.estimatedMinutes)),
      actualMinutes: sum(measuredTasks.map((t) => t.actualMinutes)),
    },
    suggestions,
    faults: {
      totalPoints: faultPoints,
      scaleMax,
      cleanWeekStreak,
      items: faults.map(({ userId: _u, waived: _w, ...f }) => f),
    },
    spending: {
      /** All outgoing money recorded in the week, whatever the category. */
      spentVnd: sum(outgoing.map((t) => t.amountVnd)),
      /** Only categories that went over their weekly limit. */
      overspentExcessVnd: sum(overspent.map((o) => o.excessVnd)),
      overspent: overspent.map(({ userId: _u, eventId: _e, occurredAt: _o, ...o }) => o),
    },
  };
}
