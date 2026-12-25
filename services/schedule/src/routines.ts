import type { EventEnvelope } from "@my-wife/contracts";
import { RoutineLevelSchema, SETTINGS, WeekdaySchema } from "@my-wife/contracts";
import { runCustomCheckinsForUser } from "./custom-checkin";
import { askMealCheckin } from "./meal-checkin";
import { sendRoutineMessage } from "./routine-message";
import type { OutageDeps } from "./outages";
import type { PlanDeps } from "./plan";
import { zoneParts, zoneSetting, zonedInstant } from "./review";
import { resolveCommitSettings } from "./routine-commit";
import type { RoutineDef } from "./routine-defs";
import { sessionEndMs, type SessionStore } from "./sessions";

const DAY_MS = 24 * 60 * 60_000;
const WEEKDAYS = WeekdaySchema.options as readonly string[];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export type RoutineLevel = ReturnType<typeof RoutineLevelSchema.parse>;
export type RoutineKind = "sleep" | "wake" | "meal" | "exercise" | "custom";

/** Increasing commitment; lowering from `commit` is loosening (spec 22 section 1). */
const LEVEL_ORDER: readonly RoutineLevel[] = ["off", "remind", "track", "commit"];

interface MealDefault {
  id: string;
  settingKey: string;
  from: string;
  to: string;
  durationMinutes: number;
}

/**
 * Meal windows. Lunch is a registry setting; breakfast and dinner defaults come from the
 * decision log (M4 audit) and may be overridden by the settings `routine.meal.<id>_window`.
 */
const MEALS: readonly MealDefault[] = [
  {
    id: "breakfast",
    settingKey: "routine.meal.breakfast_window",
    from: "06:30",
    to: "08:00",
    durationMinutes: 20,
  },
  {
    id: "lunch",
    settingKey: "routine.meal.lunch_window",
    ...(SETTINGS["routine.meal.lunch_window"].default as {
      from: string;
      to: string;
      durationMinutes: number;
    }),
  },
  {
    id: "dinner",
    settingKey: "routine.meal.dinner_window",
    from: "18:30",
    to: "20:00",
    durationMinutes: 30,
  },
];

export interface StarterRoutine {
  id: string;
  kind: RoutineKind;
  /** Level from settings, before any pending change. */
  level: RoutineLevel;
  /** Meals only: the window and the length of the block. */
  window?: { from: string; to: string; durationMinutes: number };
}

/**
 * Level of one routine: the override `routine.<id>.level`, else the group key (for example
 * `routine.meals.level`). Invalid values fall back to the registry default of the group.
 */
export function resolveRoutineLevel(
  raw: Record<string, unknown>,
  routineId: string,
  groupKey: string,
): RoutineLevel {
  const own = RoutineLevelSchema.safeParse(raw[`routine.${routineId}.level`]);
  if (own.success) return own.data;
  const group = RoutineLevelSchema.safeParse(raw[groupKey]);
  if (group.success) return group.data;
  const def = (SETTINGS as Record<string, { default: unknown }>)[groupKey]?.default;
  const parsed = RoutineLevelSchema.safeParse(def);
  return parsed.success ? parsed.data : "off";
}

function mealWindow(raw: Record<string, unknown>, m: MealDefault) {
  const v = raw[m.settingKey] as
    { from?: unknown; to?: unknown; durationMinutes?: unknown } | undefined;
  if (
    v &&
    typeof v.from === "string" &&
    TIME.test(v.from) &&
    typeof v.to === "string" &&
    TIME.test(v.to) &&
    v.from < v.to &&
    typeof v.durationMinutes === "number" &&
    Number.isInteger(v.durationMinutes) &&
    v.durationMinutes > 0
  ) {
    return { from: v.from, to: v.to, durationMinutes: v.durationMinutes };
  }
  return { from: m.from, to: m.to, durationMinutes: m.durationMinutes };
}

/** The starter template: sleep and meals at `track`, wake-up at `remind` (all settings). */
export function buildStarterRoutines(raw: Record<string, unknown>): StarterRoutine[] {
  return [
    { id: "sleep", kind: "sleep", level: resolveRoutineLevel(raw, "sleep", "routine.sleep.level") },
    { id: "wake", kind: "wake", level: resolveRoutineLevel(raw, "wake", "routine.wake.level") },
    ...MEALS.map((m): StarterRoutine => ({
      id: m.id,
      kind: "meal",
      level: resolveRoutineLevel(raw, m.id, "routine.meals.level"),
      window: mealWindow(raw, m),
    })),
  ];
}

export interface LevelChange {
  userId: string;
  routineId: string;
  /** Level that stays in force until `effectiveFrom`. */
  from: RoutineLevel;
  to: RoutineLevel;
  effectiveFrom: string;
  /** The lowering deletes the routine: from `effectiveFrom` it is `off` whatever the settings say. */
  deletion?: boolean;
  /** The user cancelled the lowering: `from` stays in force and nothing is pending. */
  cancelled?: boolean;
  /**
   * Saved levels of earlier lowerings this one replaced. Once cancelled, `from` stays in force
   * while the settings still hold one of them or `to`.
   */
  replaced?: RoutineLevel[];
}

/** An I-am-up button that the chat took; a later change of the settings does not move it. */
export interface WakeAsk {
  /** Wake time of that day (UTC ISO). */
  wakeAt: string;
  graceMinutes: number;
  /** We sent it late: this morning can never count as late. */
  excused: boolean;
  /** The deadline was decided on; it is never decided twice. */
  judged?: boolean;
  /** The `wake_late` report of this button, kept so a lost photo can take it back. */
  lateFault?: { occurredAt: string; minutesLate: number };
}

/** What the check-in question of a user routine said; the day is judged by it (#1723). */
export interface AskedCheckin {
  /** UTC instant of the routine time the grace counts from. */
  dueMs: number;
  graceMinutes: number;
  /** False when quiet hours kept the question from the chat until its deadline: no fault. */
  reachable: boolean;
  /** Meals only: the start of the window when it was asked. */
  startMs?: number;
  /** Asked below `commit` (a user routine at `track`): nothing was promised, so no fault. */
  trackOnly?: boolean;
  /** The plain message of `remind` was sent, not a question (#1751). */
  messageOnly?: boolean;
  /**
   * The record as last sent, while the routine is moved later and the new time has not been sent
   * yet; the fields above are already those of the new time (#1751).
   */
  sent?: Omit<AskedCheckin, "sent">;
}

/** Port: the Drizzle store replaces the in-memory one without touching the logic. */
export interface RoutineStore {
  getChange(userId: string, routineId: string): LevelChange | undefined;
  putChange(change: LevelChange): void;
  deleteChange(userId: string, routineId: string): void;
  hasReminded(userId: string, id: string): boolean;
  markReminded(userId: string, id: string): void;
  /** UTC ISO time of the first check-in of a local day, if any. */
  getCheckin(userId: string, routineId: string, date: string): string | undefined;
  putCheckin(userId: string, routineId: string, date: string, at: string): void;
  getAsked(userId: string, routineId: string, date: string): AskedCheckin | undefined;
  putAsked(userId: string, routineId: string, date: string, asked: AskedCheckin): void;
  getWakeAsk(userId: string, date: string): WakeAsk | undefined;
  putWakeAsk(userId: string, date: string, ask: WakeAsk): void;
  /** When the service first looked at a user whose starter routines were not stored yet. */
  getFirstSeen(userId: string): string | undefined;
  putFirstSeen(userId: string, at: string): void;
  /** Earliest local day holding a meal fault mark or a wake ask; undefined when there is none. */
  earliestJudgedDay(userId: string): string | undefined;
}

/** Start of the reminder id that marks a meal fault as raised. */
export const MISSED_ID_PREFIX = "routine-missed-";

export function createMemoryRoutineStore(): RoutineStore {
  const firstSeen = new Map<string, string>();
  const changes = new Map<string, LevelChange>();
  const reminded = new Set<string>();
  const checkins = new Map<string, string>();
  const wakeAsks = new Map<string, WakeAsk>();
  const asks = new Map<string, AskedCheckin>();
  const key = (u: string, r: string) => `${u}|${r}`;
  return {
    getChange: (u, r) => changes.get(key(u, r)),
    putChange: (c) => void changes.set(key(c.userId, c.routineId), c),
    deleteChange: (u, r) => void changes.delete(key(u, r)),
    hasReminded: (u, id) => reminded.has(key(u, id)),
    markReminded: (u, id) => void reminded.add(key(u, id)),
    getCheckin: (u, r, d) => checkins.get(`${u}|${r}|${d}`),
    putCheckin: (u, r, d, at) => void checkins.set(`${u}|${r}|${d}`, at),
    getAsked: (u, r, d) => asks.get(`${u}|${r}|${d}`),
    putAsked: (u, r, d, asked) => void asks.set(`${u}|${r}|${d}`, asked),
    getWakeAsk: (u, d) => wakeAsks.get(key(u, d)),
    getFirstSeen: (u) => firstSeen.get(u),
    putFirstSeen: (u, at) => void firstSeen.set(u, at),
    earliestJudgedDay: (u) => {
      const days = [
        ...[...reminded]
          .filter((k) => k.startsWith(`${u}|${MISSED_ID_PREFIX}`))
          .map((k) => k.slice(-10)),
        ...[...wakeAsks.keys()].filter((k) => k.startsWith(`${u}|`)).map((k) => k.slice(-10)),
      ];
      return days.sort()[0];
    },
    putWakeAsk: (u, d, ask) => void wakeAsks.set(key(u, d), ask),
  };
}

export interface RoutineDeps {
  plan: PlanDeps;
  store: RoutineStore;
  readSettings: (userId: string) => Promise<Record<string, unknown>>;
  /** The routines the user added, loaded by `readSettings`. */
  customRoutines?: (userId: string) => readonly RoutineDef[];
  /** Work sessions, to see whether the user worked through a meal window. */
  sessions?: SessionStore;
  /** Today's dish for a meal from the budget menu; undefined when there is none. */
  menuSource?: MenuSource;
  /** Since when check-ins are held; the epoch when they are durable. */
  checkinsHeldSince?: Date;
  /** False while a button reply stored by `upTo` is not handled; absent: replies are direct. */
  repliesDrained?: (upTo: Date) => Promise<boolean>;
  /** When the service was not running; a window that overlaps one raises no fault. */
  outages?: OutageDeps["outages"];
  observeStall?: OutageDeps["observeStall"];
  onOutageWaiver?: OutageDeps["onOutageWaiver"];
}

/** Port: budget's weekly menu. `date` is the user's local day (YYYY-MM-DD). */
export type MenuSource = (
  userId: string,
  date: string,
  mealId: string,
) => Promise<string | undefined>;

/** Level in force at `now`: a lowering from `commit` keeps the old level until it takes effect. */
export function effectiveLevel(
  store: RoutineStore,
  userId: string,
  routine: StarterRoutine,
  now: Date,
): RoutineLevel {
  const change = store.getChange(userId, routine.id);
  // A cancellation holds only while the saved level is still the lowered one; saving any other
  // level (for example restoring `commit`) ends it.
  if (change?.cancelled) {
    const overridden = [change.to, ...(change.replaced ?? [])];
    return overridden.includes(routine.level) ? change.from : routine.level;
  }
  if (change && now.getTime() < Date.parse(change.effectiveFrom)) return change.from;
  if (change?.deletion) return "off";
  return routine.level;
}

/** Local midnight of the next `calendar.week_start_day` strictly after `now`. */
export function nextWeekStart(now: Date, raw: Record<string, unknown>): Date {
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const parsed = WeekdaySchema.safeParse(raw["calendar.week_start_day"]);
  const startDay = parsed.success
    ? parsed.data
    : (SETTINGS["calendar.week_start_day"].default as string);
  const p = zoneParts(now.getTime(), zone);
  const delta = (WEEKDAYS.indexOf(startDay) - WEEKDAYS.indexOf(p.weekday) + 7) % 7 || 7;
  const day = new Date(Date.UTC(p.y, p.mo - 1, p.d) + delta * DAY_MS);
  return new Date(
    zonedInstant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 0, 0, zone),
  );
}

const kindOf = (routineId: string): RoutineKind =>
  routineId === "sleep" || routineId === "wake" || routineId === "exercise"
    ? routineId
    : MEALS.some((m) => m.id === routineId)
      ? "meal"
      : "custom";

/**
 * Records a saved level change and announces `routine.level_changed`. A raise, or any change
 * not starting at `commit`, applies at once; lowering from `commit` applies from the next
 * week (spec 22 section 1). A pending lowering keeps its original date when changed again.
 */
export async function changeRoutineLevel(
  deps: RoutineDeps,
  userId: string,
  input: { routineId: string; from: RoutineLevel; to: RoutineLevel; deletion?: boolean },
  now: Date,
): Promise<LevelChange> {
  const raw = await deps.readSettings(userId);
  const pending = deps.store.getChange(userId, input.routineId);
  const inForce =
    pending && !pending.cancelled && now.getTime() < Date.parse(pending.effectiveFrom)
      ? pending
      : undefined;
  const from = inForce ? inForce.from : input.from;
  const loosening =
    from === "commit" && LEVEL_ORDER.indexOf(input.to) < LEVEL_ORDER.indexOf("commit");
  const effectiveFrom = loosening
    ? (inForce?.effectiveFrom ?? nextWeekStart(now, raw).toISOString())
    : now.toISOString();
  // A lowering on top of a pending or cancelled one keeps track of the levels saved by those.
  const earlier = inForce ?? (pending?.cancelled && pending.from === from ? pending : undefined);
  const replaced = earlier ? [earlier.to, ...(earlier.replaced ?? [])] : [];
  const change: LevelChange = {
    userId,
    routineId: input.routineId,
    from,
    to: input.to,
    effectiveFrom,
    ...(replaced.length > 0 ? { replaced: [...new Set(replaced)] } : {}),
    // A pending deletion stays one until another level than `off` is chosen.
    ...(input.deletion || (inForce?.deletion && input.to === "off") ? { deletion: true } : {}),
  };
  await deps.plan.publish({
    id: `routine-level-changed-${userId}-${input.routineId}-${now.getTime()}`,
    type: "routine.level_changed",
    occurredAt: deps.plan.now().toISOString(),
    userId,
    schemaVersion: 1,
    payload: { routine: kindOf(input.routineId), from, to: input.to, effectiveFrom },
  } as EventEnvelope);
  if (loosening) deps.store.putChange(change);
  else deps.store.deleteChange(userId, input.routineId);
  return change;
}

/** Pending lowering of a routine at `now`, if any (shown on the routine card). */
export function pendingChange(
  store: RoutineStore,
  userId: string,
  routineId: string,
  now: Date,
): LevelChange | undefined {
  const c = store.getChange(userId, routineId);
  return c && !c.cancelled && now.getTime() < Date.parse(c.effectiveFrom) ? c : undefined;
}

/**
 * Cancels a pending lowering: the routine stays at its old level. Returns false when nothing is
 * pending. Applied lowerings and cancellations cannot be undone this way.
 */
export function cancelRoutineLevelChange(
  deps: RoutineDeps,
  userId: string,
  routineId: string,
  now: Date,
): boolean {
  const c = pendingChange(deps.store, userId, routineId, now);
  if (!c) return false;
  deps.store.putChange({ ...c, cancelled: true });
  return true;
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * Sends the meal reminder once the window opens, for every routine not `off`. A meal at `track`, or
 * committed on the button method, is asked with a check-in button instead; only the committed one
 * can raise a fault. A `remind` routine only sends the message. Idempotent;
 * `now` is a parameter; state is saved only after a successful publish.
 */
export async function runRoutineRemindersForUser(
  deps: RoutineDeps,
  userId: string,
  now: Date,
): Promise<void> {
  const raw = await deps.readSettings(userId);
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const nowMs = now.getTime();
  const p = zoneParts(nowMs, zone);
  const date = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
  await runCustomCheckinsForUser(deps, userId, raw, now);
  for (const r of buildStarterRoutines(raw)) {
    if (!r.window) continue;
    const level = effectiveLevel(deps.store, userId, r, now);
    if (level === "off") continue;
    const [fh, fm] = r.window.from.split(":").map(Number) as [number, number];
    const [th, tm] = r.window.to.split(":").map(Number) as [number, number];
    const startMs = zonedInstant(p.y, p.mo, p.d, fh, fm, zone);
    const endMs = zonedInstant(p.y, p.mo, p.d, th, tm, zone);
    if (nowMs < startMs || nowMs >= endMs) continue;
    const id = `routine-reminder-${userId}-${r.id}-${date}`;
    const trackOnly = level === "track";
    const committedButton =
      level === "commit" && resolveCommitSettings(raw, r.id, startMs).method === "button";
    if (trackOnly || committedButton) {
      const day = { date, startMs, endMs, now, trackOnly };
      await askMealCheckin(deps, userId, raw, { ...r, window: r.window }, day);
      // Should the method change later today, no second reminder follows.
      deps.store.markReminded(userId, id);
      continue;
    }
    await sendRoutineMessage(deps, userId, {
      routineId: r.id,
      date,
      startMs,
      dueMs: endMs,
      graceMinutes: resolveCommitSettings(raw, r.id, startMs).graceMinutes,
      belowCommit: level !== "commit",
      raw,
      payload: {
        routine: r.kind,
        dueAt: new Date(startMs).toISOString(),
        messageKey: `routine.meal_reminder.${r.id}`,
        params: { from: r.window.from, to: r.window.to, minutes: r.window.durationMinutes },
      },
    });
  }
}

/**
 * Once a meal window has passed and a work session overlapped it, prompts a meal break (once
 * per meal and day). When the budget has a menu for the day the prompt names the dish; a
 * missing menu or a failed lookup gives the plain prompt. Never a fault. `now` is a parameter.
 */
export async function runMealBreakPromptsForUser(
  deps: RoutineDeps,
  userId: string,
  now: Date,
): Promise<void> {
  if (!deps.sessions) return;
  const raw = await deps.readSettings(userId);
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const nowMs = now.getTime();
  const p = zoneParts(nowMs, zone);
  const date = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
  const mine = deps.sessions.all().filter((s) => s.userId === userId);
  for (const r of buildStarterRoutines(raw)) {
    if (!r.window) continue;
    if (effectiveLevel(deps.store, userId, r, now) === "off") continue;
    const [fh, fm] = r.window.from.split(":").map(Number) as [number, number];
    const [th, tm] = r.window.to.split(":").map(Number) as [number, number];
    const startMs = zonedInstant(p.y, p.mo, p.d, fh, fm, zone);
    const endMs = zonedInstant(p.y, p.mo, p.d, th, tm, zone);
    if (nowMs < endMs) continue;
    const id = `routine-meal-break-${userId}-${r.id}-${date}`;
    if (deps.store.hasReminded(userId, id)) continue;
    const worked = mine.some(
      (s) => Date.parse(s.startedAt) < endMs && sessionEndMs(s, nowMs) > startMs,
    );
    if (!worked) continue;
    let dish: string | undefined;
    try {
      dish = await deps.menuSource?.(userId, date, r.id);
    } catch {
      dish = undefined;
    }
    dish = dish?.trim() || undefined;
    await deps.plan.publish({
      id,
      type: "routine.reminder_due",
      occurredAt: deps.plan.now().toISOString(),
      userId,
      schemaVersion: 1,
      payload: {
        routine: r.kind,
        dueAt: new Date(endMs).toISOString(),
        messageKey: `routine.meal_break.${r.id}${dish ? "_menu" : ""}`,
        params: { minutes: r.window.durationMinutes, ...(dish ? { dish } : {}) },
      },
    } as EventEnvelope);
    deps.store.markReminded(userId, id);
  }
}

export async function runRoutineReminderJob(
  deps: RoutineDeps,
  now: Date,
): Promise<{ checked: number; failed: string[] }> {
  const users = [...new Set(deps.plan.store.allWeeks().map((w) => w.userId))];
  const failed: string[] = [];
  for (const userId of users) {
    try {
      await runRoutineRemindersForUser(deps, userId, now);
      await runMealBreakPromptsForUser(deps, userId, now);
    } catch {
      failed.push(userId);
    }
  }
  return { checked: users.length, failed };
}
