import { randomUUID } from "node:crypto";
import { RoutineHeldFieldSchema, SETTINGS, WeekdaySchema } from "@my-wife/contracts";
import type { RoutineCheckinMethod } from "@my-wife/contracts";
import { resolveCommitSettings } from "./routine-commit";
import {
  heldAfterEdit,
  heldAt,
  stricter,
  type HeldObligation,
  type Obligation,
} from "./routine-held";
import { zoneParts, zoneSetting, zonedInstant } from "./review";
import { NIGHT_SPAN_MS, nightEndMs } from "./sleep";
import { routineStreak, weekMarks, type WeekFacts } from "./routine-week";
import {
  buildStarterRoutines,
  effectiveLevel,
  pendingChange,
  type RoutineKind,
  type RoutineLevel,
  type RoutineStore,
} from "./routines";

const DAY_MS = 24 * 60 * 60_000;
const WEEKDAYS = WeekdaySchema.options as readonly string[];
const pad = (n: number) => String(n).padStart(2, "0");

export interface RoutineCommitDef {
  method: RoutineCheckinMethod;
  graceMinutes: number;
  faultWeight: number;
}

/**
 * One routine of one user. The store is the source of truth for name, time, lead and commit
 * settings once a user has read their routines. The level of every routine lives here too: a
 * starter takes its first level from the `routine.*.level` settings when seeded, and afterwards
 * only the level-changes route writes it.
 */
export interface RoutineDef {
  userId: string;
  id: string;
  kind: RoutineKind;
  /** Null for a starter never renamed; the web then names it by kind from the locale files. */
  name: string | null;
  /** Local `HH:MM`. */
  time: string;
  leadMinutes: number;
  /** The saved level; a pending lowering from `commit` is applied by `effectiveLevel`. */
  level: RoutineLevel;
  commit: RoutineCommitDef;
  /** Meals only: the window; its start follows `time`. */
  window?: { from: string; to: string; durationMinutes: number };
  /**
   * The routine is deleted from this instant (ISO, UTC): at once, or next week when it was at
   * `commit`. A custom routine is then removed; a starter is kept hidden with its settings, so
   * it is never seeded again.
   */
  deleteFrom?: string;
  /**
   * Since when the routine has been at `track` or `commit` without a break (ISO, UTC). A day
   * whose deadline is earlier was never tracked. Unset for a starter still as seeded.
   */
  trackedSince?: string;
  /** Since when it has been at `commit`; no fault for a deadline earlier than this. */
  committedSince?: string;
  /**
   * What stays in force until a next week after the routine was loosened at `commit`, one entry
   * per week, ordered by its end. Lapsed entries are kept: days before are still judged by them.
   */
  held?: HeldObligation[];
  /**
   * The time still in force after an edit that may not move today's obligation: the bedtime of
   * the current night, or a time of today moved to a moment already past.
   */
  heldTime?: { time: string; until: string };
  /** Meal method switches stored before `held` (#1722). Read only. */
  buttonUntil?: string;
  /**
   * Starters only: when the service first saw the user (#1394), which can be before they were
   * stored. A deadline before it with no check-in is not a miss, and no fault; recorded facts
   * are still marked. Routines stored before #1391 have none.
   */
  seededAt?: string;
  /** Since when the level has been `off` or `remind`, when a level change put it there. */
  untrackedSince?: string;
  /**
   * Past stretches without tracking, each cut at the start of the week in which tracking began
   * again, so that the reviews of earlier weeks never change.
   */
  untrackedSpans?: TimeSpan[];
}

/** From `from` up to but not including `to` (ISO, UTC). */
export interface TimeSpan {
  from: string;
  to: string;
}

const isTracked = (l: RoutineLevel) => l === "track" || l === "commit";

/**
 * `def` with its tracking dates after the level in force goes from `from` to `to`. A lowering
 * holds from `effectiveFrom`; `weekStart` is the start of the week running at `at`.
 */
export function stampLevelStart(
  def: RoutineDef,
  change: { from: RoutineLevel; to: RoutineLevel; effectiveFrom: string },
  at: Date,
  weekStart: Date,
): RoutineDef {
  const { from, to, effectiveFrom } = change;
  const next = { ...def };
  if (to === "commit" && from !== "commit") next.committedSince = at.toISOString();
  if (!isTracked(to) && isTracked(from)) next.untrackedSince = effectiveFrom;
  if (isTracked(to) && !isTracked(from)) {
    next.trackedSince = at.toISOString();
    const since = Math.max(
      weekStart.getTime(),
      def.untrackedSince ? Date.parse(def.untrackedSince) : -Infinity,
    );
    const span = { from: new Date(since).toISOString(), to: at.toISOString() };
    next.untrackedSpans = [...(def.untrackedSpans ?? []), span];
    delete next.untrackedSince;
  }
  return next;
}

/** Port: the Drizzle store replaces the in-memory one without touching the logic. */
export interface RoutineDefStore {
  list(userId: string): RoutineDef[];
  get(userId: string, id: string): RoutineDef | undefined;
  put(def: RoutineDef): void;
  remove(userId: string, id: string): void;
}

export function createMemoryRoutineDefStore(): RoutineDefStore {
  const byUser = new Map<string, Map<string, RoutineDef>>();
  const mine = (u: string) => {
    let m = byUser.get(u);
    if (!m) byUser.set(u, (m = new Map()));
    return m;
  };
  return {
    list: (u) => [...mine(u).values()].map((d) => ({ ...d })),
    get: (u, id) => {
      const d = mine(u).get(id);
      return d ? { ...d } : undefined;
    },
    put: (d) => void mine(d.userId).set(d.id, { ...d }),
    remove: (u, id) => void mine(u).delete(id),
  };
}

/**
 * `store` with a wake-up saved as `web_activity`, from before that was refused, read as the
 * photo challenge: web activity proves nothing about getting up.
 */
export function readingStoredWakeMethod(store: RoutineDefStore): RoutineDefStore {
  const read = (d: RoutineDef): RoutineDef =>
    d.id === "wake" && d.commit.method === "web_activity"
      ? { ...d, commit: { ...d.commit, method: "photo_challenge" } }
      : d;
  return {
    list: (userId) => store.list(userId).map(read),
    get: (userId, id) => {
      const d = store.get(userId, id);
      return d && read(d);
    },
    put: (def) => store.put(def),
    remove: (userId, id) => store.remove(userId, id),
  };
}

const minutesOf = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const timeOf = (m: number) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

/** Moves a meal window to start at `time`, keeping its length; null when it would pass midnight. */
export function shiftWindow(
  w: { from: string; to: string; durationMinutes: number },
  time: string,
): { from: string; to: string; durationMinutes: number } | null {
  const end = minutesOf(time) + (minutesOf(w.to) - minutesOf(w.from));
  return end > 23 * 60 + 59 ? null : { ...w, from: time, to: timeOf(end) };
}

const num = (raw: Record<string, unknown>, key: keyof typeof SETTINGS): number => {
  const v = raw[key];
  return typeof v === "number" && Number.isInteger(v) && v >= 0
    ? v
    : (SETTINGS[key].default as number);
};

/** The starter routines with their values from the current settings (first read of a user). */
export function seedRoutineDefs(
  userId: string,
  raw: Record<string, unknown>,
  at: Date,
): RoutineDef[] {
  return buildStarterRoutines(raw).map((r) => {
    const c = resolveCommitSettings(raw, r.id);
    const time =
      r.id === "wake"
        ? String(raw["routine.wake.time"] ?? SETTINGS["routine.wake.time"].default)
        : r.id === "sleep"
          ? String(raw["routine.sleep.start"] ?? SETTINGS["routine.sleep.start"].default)
          : (r.window?.from ?? "00:00");
    return {
      userId,
      id: r.id,
      kind: r.kind,
      name: null,
      time,
      leadMinutes: r.id === "sleep" ? num(raw, "routine.bedtime_lead_minutes") : 0,
      level: r.level,
      commit: { method: c.method, graceMinutes: c.graceMinutes, faultWeight: c.weight },
      ...(r.window ? { window: r.window } : {}),
      seededAt: at.toISOString(),
    };
  });
}

/**
 * The settings view of a user whose starters are not stored yet: nothing was promised before
 * `firstSeen`, so no starter deadline earlier than it is missed or faulted.
 */
export function overlayFirstSeen(
  raw: Record<string, unknown>,
  firstSeen: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  for (const id of STARTER_ORDER) out[`routine.seeded_at.${id}`] = firstSeen;
  return out;
}

/** Reads the routines of a user, seeding the starter set from the settings on the first read. */
export function ensureRoutineDefs(
  store: RoutineDefStore,
  userId: string,
  raw: Record<string, unknown>,
  at: Date,
): RoutineDef[] {
  const existing = store.list(userId);
  if (existing.length > 0) return existing;
  const seeded = seedRoutineDefs(userId, raw, at);
  for (const d of seeded) store.put(d);
  return seeded;
}

export const isStarter = (def: RoutineDef) => def.kind !== "custom";

export const isDeleted = (def: RoutineDef, at: Date) =>
  def.deleteFrom !== undefined && at.getTime() >= Date.parse(def.deleteFrom);

/** `held`, or the meal method switch stored before it. */
const holdsOf = (def: RoutineDef): HeldObligation[] | undefined =>
  def.held ?? (def.buttonUntil ? [{ method: "button", until: def.buttonUntil }] : undefined);

/** `def` with the obligation in force at `atMs`, which may be stricter than the user's choice. */
export function effectiveDef(def: RoutineDef, atMs: number): RoutineDef {
  const obligation = stricter(def.id, heldAt(holdsOf(def), atMs), {
    ...def.commit,
    time: def.time,
  });
  const kept = def.heldTime;
  const time = kept && atMs < Date.parse(kept.until) ? kept.time : obligation.time;
  const window = def.window && time !== def.time ? shiftWindow(def.window, time) : def.window;
  const { method, graceMinutes, faultWeight } = obligation;
  return {
    ...def,
    time,
    commit: { method, graceMinutes, faultWeight },
    ...(window ? { window } : {}),
  };
}

const obligationOf = (def: RoutineDef): Obligation => ({ ...def.commit, time: def.time });

const HELD_FIELDS = RoutineHeldFieldSchema.options;

/**
 * The values in force at `atMs` and, for each that is not the user's choice yet, the instant the
 * choice takes over: the last end of a hold before which another value still applies (MW-758).
 */
function heldView(def: RoutineDef, atMs: number) {
  const inForceAt = (ms: number) => obligationOf(effectiveDef(def, ms));
  const chosen = obligationOf(def);
  const inForce = inForceAt(atMs);
  const ends = [...(holdsOf(def) ?? []), ...(def.heldTime ? [def.heldTime] : [])]
    .map((h) => Date.parse(h.until))
    .filter((end) => end > atMs)
    .sort((a, b) => b - a);
  const heldChanges = HELD_FIELDS.filter((field) => inForce[field] !== chosen[field]).map(
    (field) => {
      // A value differs now, so it differs just before at least one of these ends.
      const last = ends.find((end) => inForceAt(end - 1)[field] !== chosen[field])!;
      return { field, effectiveFrom: new Date(last).toISOString() };
    },
  );
  // Not a held field: it follows the time in force. A meal is asked, and judged, at its window end.
  const dueTime = effectiveDef(def, atMs).window?.to ?? inForce.time;
  return { inForce: { ...inForce, dueTime }, heldChanges };
}

/**
 * Until when the time `was`, in force at the edit, has to stay although the routine now reads
 * `time`; undefined when the new time may apply at once. A bedtime applies from the next night:
 * the running or coming night, the first one not over at its wake time, keeps the old one for as
 * long as the sleep job may still open it. Another time applies from tomorrow when its new moment of today is already past.
 */
function timeHeldUntil(
  routineId: string,
  was: string,
  time: string,
  atMs: number,
  raw: Record<string, unknown>,
): number | undefined {
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const p = zoneParts(atMs, zone);
  /** The instant of `hhmm` on the local date `offset` days from that of the edit. */
  const on = (offset: number, hhmm: string) => {
    const day = new Date(Date.UTC(p.y, p.mo - 1, p.d) + offset * DAY_MS);
    const minutes = minutesOf(hhmm);
    return zonedInstant(
      day.getUTCFullYear(),
      day.getUTCMonth() + 1,
      day.getUTCDate(),
      Math.floor(minutes / 60),
      minutes % 60,
      zone,
    );
  };
  if (routineId === "sleep") {
    const dateOf = (offset: number) =>
      new Date(Date.UTC(p.y, p.mo - 1, p.d) + offset * DAY_MS).toISOString().slice(0, 10);
    let offset = -1;
    while (atMs >= nightEndMs(raw, dateOf(offset), on(offset, was), zone)) offset += 1;
    return on(offset, was) + NIGHT_SPAN_MS;
  }
  return on(0, time) > atMs ? undefined : on(1, "00:00");
}

/**
 * The times of a committed bedtime at `atMs`. `heldTime` carries one night only: once that night
 * is over, or when the week's own time is more lenient, it must not become a hold of a week.
 */
function bedtimesAt(before: RoutineDef, atMs: number, raw: Record<string, unknown>) {
  const inForce = effectiveDef(before, atMs).time;
  const kept = before.heldTime;
  if (!kept || atMs >= Date.parse(kept.until)) return { coming: inForce, toHold: inForce };
  const weekTime = effectiveDef({ ...before, heldTime: undefined }, atMs).time;
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const bedtimeMs = Date.parse(kept.until) - NIGHT_SPAN_MS;
  const p = zoneParts(bedtimeMs, zone);
  const date = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
  if (atMs >= nightEndMs(raw, date, bedtimeMs, zone)) return { coming: weekTime, toHold: weekTime };
  const commit = { ...before.commit, time: weekTime };
  const carryIsStricter = stricter(before.id, { time: inForce }, commit).time === inForce;
  return { coming: inForce, toHold: carryIsStricter ? weekTime : inForce };
}

/**
 * `next`, the edit of a committed routine, with whatever it loosens held until `weekEnd`, the
 * start of the next week. A tightening applies at once, except where the time would move the
 * current obligation (`timeHeldUntil`).
 */
export function holdLoosening(
  before: RoutineDef,
  next: RoutineDef,
  at: Date,
  weekEnd: Date,
  raw: Record<string, unknown>,
): RoutineDef {
  const atMs = at.getTime();
  const bedtime = next.id === "sleep" ? bedtimesAt(before, atMs, raw) : undefined;
  const inForce = obligationOf(effectiveDef(before, atMs));
  const was = bedtime ? { ...inForce, time: bedtime.toHold } : inForce;
  const holds = holdsOf(before) ?? [];
  const lapsed = holds.filter((h) => Date.parse(h.until) <= atMs);
  // A week start setting moved since must not end a running hold early.
  const running = heldAt(holds, atMs);
  const until = new Date(
    Math.max(weekEnd.getTime(), running ? Date.parse(running.until) : 0),
  ).toISOString();
  const { held: _held, heldTime: _time, buttonUntil: _legacy, ...plain } = next;
  const added = heldAfterEdit(next.id, was, obligationOf(plain), until);
  const held = added ? [...lapsed, added] : lapsed;
  const result: RoutineDef = { ...plain, ...(held.length > 0 ? { held } : {}) };
  // An edit that leaves the bedtime alone leaves the night it is carried for alone too.
  if (bedtime && next.time === before.time) {
    return before.heldTime ? { ...result, heldTime: before.heldTime } : result;
  }
  // A bedtime counts as moved also while a hold keeps the old one: the hold can end between now
  // and the coming night, as on the last evening of the week (#1735).
  const from = bedtime ? bedtime.coming : was.time;
  const time = bedtime ? next.time : effectiveDef(result, atMs).time;
  if (time === from) return result;
  const keptUntil = timeHeldUntil(next.id, from, time, atMs, raw);
  if (keptUntil === undefined) return result;
  return { ...result, heldTime: { time: from, until: new Date(keptUntil).toISOString() } };
}

/** Order of the starter routines on the Routines screen; own routines follow as created. */
const STARTER_ORDER: readonly string[] = ["wake", "sleep", "breakfast", "lunch", "dinner"];

export function orderRoutines(defs: readonly RoutineDef[]): RoutineDef[] {
  const rank = (d: RoutineDef) =>
    isStarter(d) ? STARTER_ORDER.indexOf(d.id) : STARTER_ORDER.length;
  return [...defs].sort((a, b) => rank(a) - rank(b));
}

export function newCustomRoutineId(): string {
  return `custom_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

/**
 * The stored values laid over the settings, so every consumer that reads settings (wake, sleep,
 * missed check-ins, meal windows) sees what the user edited. `routine.commit.<routine>` lives
 * in the store (decision of MW-503); the settings key is read only as the seed. A starter
 * deleted by `now` reads as level `off`. Times and commit settings are those in force at `now`;
 * `routine.held.<routine>` lets a day still be judged by what was in force then.
 */
export function overlayRoutineSettings(
  raw: Record<string, unknown>,
  defs: readonly RoutineDef[],
  now: Date,
): Record<string, unknown> {
  if (defs.length === 0) return raw;
  const out: Record<string, unknown> = { ...raw };
  for (const stored of defs) {
    const d = effectiveDef(stored, now.getTime());
    // The stored level is the only one: every consumer reads it through the settings view.
    if (isStarter(d)) out[`routine.${d.id}.level`] = isDeleted(d, now) ? "off" : d.level;
    out[`routine.commit.${d.id}`] = {
      method: d.commit.method,
      grace_minutes: d.commit.graceMinutes,
      fault_weight: d.commit.faultWeight,
    };
    if (d.seededAt) out[`routine.seeded_at.${d.id}`] = d.seededAt;
    if (d.trackedSince) out[`routine.tracked_since.${d.id}`] = d.trackedSince;
    if (d.committedSince) out[`routine.committed_since.${d.id}`] = d.committedSince;
    const held = holdsOf(stored);
    if (held) out[`routine.held.${d.id}`] = held;
    if (d.untrackedSpans) out[`routine.untracked_spans.${d.id}`] = d.untrackedSpans;
    if (d.id === "wake") out["routine.wake.time"] = d.time;
    if (d.id === "sleep") {
      out["routine.sleep.start"] = d.time;
      out["routine.bedtime_lead_minutes"] = d.leadMinutes;
    }
    if (d.window && d.kind === "meal") out[`routine.meal.${d.id}_window`] = d.window;
  }
  return out;
}

/** The seven local dates of the running week, from `calendar.week_start_day`. */
export function weekDates(now: Date, raw: Record<string, unknown>): string[] {
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const parsed = WeekdaySchema.safeParse(raw["calendar.week_start_day"]);
  const startDay = parsed.success
    ? parsed.data
    : (SETTINGS["calendar.week_start_day"].default as string);
  const p = zoneParts(now.getTime(), zone);
  const back = (WEEKDAYS.indexOf(p.weekday) - WEEKDAYS.indexOf(startDay) + 7) % 7;
  const first = Date.UTC(p.y, p.mo - 1, p.d) - back * DAY_MS;
  return Array.from({ length: 7 }, (_, i) =>
    new Date(first + i * DAY_MS).toISOString().slice(0, 10),
  );
}

/** Local midnight that opens the running week. */
export function weekStartAt(now: Date, raw: Record<string, unknown>): Date {
  const [y, mo, d] = weekDates(now, raw)[0]!.split("-").map(Number) as [number, number, number];
  return new Date(zonedInstant(y, mo, d, 0, 0, zoneSetting(raw["calendar.time_zone"])));
}

export function localDate(now: Date, raw: Record<string, unknown>): string {
  const p = zoneParts(now.getTime(), zoneSetting(raw["calendar.time_zone"]));
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
}

/** The card of one routine at `at`. The week strip is decided by code from `facts`; without them every mark is none. */
export function routineView(
  store: RoutineStore,
  def: RoutineDef,
  raw: Record<string, unknown>,
  at: Date,
  facts?: WeekFacts,
) {
  const base = { id: def.id, kind: def.kind, level: def.level };
  const level = effectiveLevel(store, def.userId, base, at);
  const pending = pendingChange(store, def.userId, def.id, at);
  return {
    id: def.id,
    kind: def.kind,
    name: def.name,
    time: def.time,
    leadMinutes: def.leadMinutes,
    level,
    ...(def.window ? { window: def.window } : {}),
    commit: {
      method: def.commit.method,
      graceMinutes: def.commit.graceMinutes,
      faultWeight: def.commit.faultWeight,
      /** Same value as `faultWeight`, kept for the earlier response shape. */
      weight: def.commit.faultWeight,
    },
    pendingChange: pending ? { to: pending.to, effectiveFrom: pending.effectiveFrom } : null,
    ...heldView(def, at.getTime()),
    week: facts
      ? weekMarks(facts, def, level, raw, weekDates(at, raw), at)
      : weekDates(at, raw).map((date) => ({ date, mark: "none" as const })),
    streak: facts ? routineStreak(facts, def, level, raw, at) : 0,
  };
}
