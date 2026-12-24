import { randomUUID } from "node:crypto";
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";
import { countsTowardWeek, type FaultStore } from "./fault";
import { userWeekWindow, type WeekZone } from "./user-week";
import type { Awaitable } from "./keyed-queue";
import type { PenaltyService } from "./penalty";
import {
  DEFAULT_WEEKLY_PENALTY_SETTINGS,
  computeWeeklyPenalty,
  type PenaltyThreshold,
  type SignedPenaltyTerms,
  type WeeklyPenaltySettings,
} from "./weekly-penalty";

const WEEK_MS = 7 * 24 * 3_600_000;

/** The week as schedule and budget define it: seven UTC days from `firstDay`, end exclusive. */
export function weekWindow(firstDay: string): { from: Date; to: Date } {
  const from = new Date(`${firstDay}T00:00:00.000Z`);
  return { from, to: new Date(from.getTime() + WEEK_MS) };
}

export { userWeekWindow };

/**
 * Whether every fault event published up to `now` has been consumed. Without a check (no bus in
 * between) the answer is yes; a check that fails counts as not yet, so a week is never computed
 * from a ledger that a queued fault has not reached.
 */
export async function faultsReadUpTo(
  check: ((upTo: Date) => Promise<boolean>) | undefined,
  now: Date,
): Promise<boolean> {
  if (!check) return true;
  try {
    return await check(now);
  } catch {
    return false;
  }
}

/**
 * The stored result of one week for one user. It keeps every input of the computation (fault
 * ids, thresholds, cap, carried debt), so the week can be re-run and get the same output.
 * A week is computed once; later changes to faults never rewrite it.
 */
export type WeeklyPenaltyRecord = {
  id: string;
  weekId: string;
  firstDay: string;
  sourceEventId: string;
  computedAt: string;
  points: number;
  faultIds: string[];
  thresholds: readonly PenaltyThreshold[];
  weeklyCapVnd: number;
  /** Signed contract the thresholds and cap came from; absent when none priced the week. */
  contractId?: string;
  carriedInVnd: number;
  rawPenaltyVnd: number;
  issuedVnd: number;
  /** Debt carried to the next week (excess over the cap). */
  carryOutVnd: number;
  /** Ledger entry of the issued penalty; null when nothing was issued. */
  penaltyId: string | null;
};

export interface WeeklyPenaltyStore {
  /**
   * Atomically inserts the record unless the user has one with its week id or its first day;
   * returns whether it did.
   */
  insertOnce(userId: string, record: WeeklyPenaltyRecord): Awaitable<boolean>;
  find(userId: string, weekId: string): Awaitable<WeeklyPenaltyRecord | undefined>;
  /** The record that settled the week starting on `firstDay`, under whatever week id. */
  findByFirstDay(userId: string, firstDay: string): Awaitable<WeeklyPenaltyRecord | undefined>;
  attachPenalty(userId: string, weekId: string, penaltyId: string): Awaitable<void>;
  /** Debt carried out of the latest week that starts before `firstDay`; 0 when none. */
  carriedInto(userId: string, firstDay: string): Awaitable<number>;
  list(userId: string): Awaitable<readonly WeeklyPenaltyRecord[]>;
  /** Keeps a `week.closed` that cannot be computed yet; one per user and week. */
  defer(event: EventEnvelope): Awaitable<void>;
  undefer(userId: string, weekId: string): Awaitable<void>;
  /** Every waiting week close, oldest week first. */
  deferred(): Awaitable<readonly EventEnvelope[]>;
}

/** Week closes waiting for their faults, in memory. */
export class DeferredWeeks {
  private readonly events = new Map<string, EventEnvelope>();
  add(event: EventEnvelope) {
    const { weekId } = event.payload as EventPayload<"week.closed">;
    this.events.set(JSON.stringify([event.userId, weekId]), event);
  }
  remove(userId: string, weekId: string) {
    this.events.delete(JSON.stringify([userId, weekId]));
  }
  all() {
    const day = (e: EventEnvelope) => (e.payload as EventPayload<"week.closed">).firstDay;
    return [...this.events.values()].sort((a, b) => day(a).localeCompare(day(b)));
  }
}

export class InMemoryWeeklyPenaltyStore implements WeeklyPenaltyStore {
  private readonly rows = new Map<string, WeeklyPenaltyRecord[]>();
  private readonly waiting = new DeferredWeeks();
  defer(event: EventEnvelope) {
    this.waiting.add(event);
  }
  undefer(userId: string, weekId: string) {
    this.waiting.remove(userId, weekId);
  }
  deferred() {
    return this.waiting.all();
  }
  insertOnce(userId: string, record: WeeklyPenaltyRecord) {
    const list = this.rows.get(userId) ?? [];
    if (list.some((r) => r.weekId === record.weekId || r.firstDay === record.firstDay))
      return false;
    list.push(Object.freeze(record));
    this.rows.set(userId, list);
    return true;
  }
  find(userId: string, weekId: string) {
    return this.rows.get(userId)?.find((r) => r.weekId === weekId);
  }
  findByFirstDay(userId: string, firstDay: string) {
    return this.rows.get(userId)?.find((r) => r.firstDay === firstDay);
  }
  attachPenalty(userId: string, weekId: string, penaltyId: string) {
    const list = this.rows.get(userId) ?? [];
    const i = list.findIndex((r) => r.weekId === weekId);
    if (i >= 0) list[i] = Object.freeze({ ...list[i]!, penaltyId });
  }
  carriedInto(userId: string, firstDay: string) {
    const prior = (this.rows.get(userId) ?? [])
      .filter((r) => r.firstDay < firstDay)
      .sort((a, b) => (a.firstDay < b.firstDay ? -1 : 1));
    return prior.length === 0 ? 0 : prior[prior.length - 1]!.carryOutVnd;
  }
  list(userId: string) {
    return this.rows.get(userId) ?? [];
  }
}

export type WeeklyPenaltyResult = Pick<
  WeeklyPenaltyRecord,
  "weekId" | "points" | "carriedInVnd" | "rawPenaltyVnd" | "issuedVnd" | "carryOutVnd" | "penaltyId"
> & {
  duplicate: boolean;
  /** True while the week runs or a fault of it is not `final`: nothing is computed yet. */
  waiting: boolean;
};

export type WeeklyPenaltyServiceDeps = {
  faultStore: Pick<FaultStore, "list">;
  weeklyStore: WeeklyPenaltyStore;
  penalties: Pick<PenaltyService, "issueMonitoring">;
  /** Thresholds and cap signed for the week; they win over the current settings. */
  readSignedTerms?: (
    userId: string,
    week: { firstDay: string; end: Date },
  ) => Promise<SignedPenaltyTerms | undefined>;
  /** Thresholds and cap of the user's settings, for a week nothing was signed for. */
  readSettings?: (userId: string, at: Date) => Promise<WeeklyPenaltySettings>;
  /**
   * `calendar.time_zone` of the user, with the zone a running week still keeps after a change;
   * the week is seven UTC days from `firstDay` when absent.
   */
  readTimeZone?: (userId: string) => Promise<string | WeekZone>;
  /** Whether the fault stream is read up to a time; the week waits while it is not. */
  faultsDrained?: (upTo: Date) => Promise<boolean>;
  newId?: () => string;
};

export const weekIdOf = (e: EventEnvelope) => (e.payload as EventPayload<"week.closed">).weekId;

/** Every method takes `now`; nothing here reads the system clock. */
export function createWeeklyPenaltyService(deps: WeeklyPenaltyServiceDeps) {
  const newId = deps.newId ?? randomUUID;
  const readSettings = deps.readSettings ?? (async () => DEFAULT_WEEKLY_PENALTY_SETTINGS);

  async function issue(userId: string, record: WeeklyPenaltyRecord, now: Date) {
    if (record.issuedVnd <= 0) return;
    // The fact is the closed week: its last instant, so a trial that ended at the week
    // boundary still covers it however late the penalty is computed.
    const zone = await deps.readTimeZone?.(userId);
    const { to } = zone ? userWeekWindow(record.firstDay, zone) : weekWindow(record.firstDay);
    const out = await deps.penalties.issueMonitoring(
      userId,
      {
        factAt: new Date(to.getTime() - 1).toISOString(),
        sourceKey: `monitoring:${record.weekId}`,
        amountVnd: record.issuedVnd,
        transferCode: `MW-PH-MON-${record.weekId.replace(/-/g, "").slice(0, 8)}`,
        contractId: record.contractId,
        detail: {
          sourceEventId: record.sourceEventId,
          weeklyRecordId: record.id,
          weekId: record.weekId,
          firstDay: record.firstDay,
          points: record.points,
          faultIds: record.faultIds,
          carriedInVnd: record.carriedInVnd,
          rawPenaltyVnd: record.rawPenaltyVnd,
          carryOutVnd: record.carryOutVnd,
        },
      },
      now,
    );
    await deps.weeklyStore.attachPenalty(userId, record.weekId, out.penaltyId);
    return out.penaltyId;
  }

  const view = (
    r: WeeklyPenaltyRecord,
    duplicate: boolean,
    waiting = false,
  ): WeeklyPenaltyResult => ({
    waiting,
    weekId: r.weekId,
    points: r.points,
    carriedInVnd: r.carriedInVnd,
    rawPenaltyVnd: r.rawPenaltyVnd,
    issuedVnd: r.issuedVnd,
    carryOutVnd: r.carryOutVnd,
    penaltyId: r.penaltyId,
    duplicate,
  });

  /** The first day was settled under another week id: nothing is computed or issued. */
  const settledElsewhere = (weekId: string): WeeklyPenaltyResult => ({
    weekId,
    points: 0,
    carriedInVnd: 0,
    rawPenaltyVnd: 0,
    issuedVnd: 0,
    carryOutVnd: 0,
    penaltyId: null,
    duplicate: true,
    waiting: false,
  });

  return {
    /**
     * Consumes `week.closed`: waits until the user's week has ended and every fault of it is
     * `final`, then sums
     * the points of the faults (outcomes `accepted` and `waived_system` do not count), computes the penalty with the
     * signed (else current) thresholds and cap and the carried debt, stores the computation, and issues one
     * `monitoring` ledger entry when the amount is above zero. Once per user and first day: a
     * redelivery returns the stored result and only completes an event still owed; another week
     * id with the same first day is a duplicate that issues nothing.
     */
    async onWeekClosed(event: EventEnvelope, now: Date): Promise<WeeklyPenaltyResult> {
      const result = await compute(event, now);
      if (result.waiting) await deps.weeklyStore.defer(event);
      else await deps.weeklyStore.undefer(event.userId, weekIdOf(event));
      return result;
    },

    /** Computes the penalty of every waiting week that has ended with all faults `final`. */
    async runDeferred(now: Date): Promise<WeeklyPenaltyResult[]> {
      const done: WeeklyPenaltyResult[] = [];
      for (const event of await deps.weeklyStore.deferred()) {
        const result = await compute(event, now);
        if (result.waiting) continue;
        await deps.weeklyStore.undefer(event.userId, weekIdOf(event));
        done.push(result);
      }
      return done;
    },
  };

  async function compute(event: EventEnvelope, now: Date): Promise<WeeklyPenaltyResult> {
    {
      const { userId } = event;
      const p = event.payload as EventPayload<"week.closed">;
      const existing = await deps.weeklyStore.find(userId, p.weekId);
      const settled = await deps.weeklyStore.findByFirstDay(userId, p.firstDay);
      if (existing) {
        // A second row of one first day, stored before the constraint, charges nothing new.
        if (existing.penaltyId !== null || settled?.weekId === p.weekId) {
          await issue(userId, existing, now);
        }
        return view((await deps.weeklyStore.find(userId, p.weekId))!, true);
      }
      if (settled) return settledElsewhere(p.weekId);
      const zone = await deps.readTimeZone?.(userId);
      const { from, to } = zone ? userWeekWindow(p.firstDay, zone) : weekWindow(p.firstDay);
      const signed = await deps.readSignedTerms?.(userId, { firstDay: p.firstDay, end: to });
      const settings = signed ?? (await readSettings(userId, now));
      const inWeek = (await deps.faultStore.list(userId)).filter((f) => {
        const t = Date.parse(f.occurredAt);
        return t >= from.getTime() && t < to.getTime();
      });
      // The week's penalty is issued only after the user's week has ended (`schedule` announces
      // the close by UTC days) and every fault of the week is final.
      if (
        now < to ||
        !(await faultsReadUpTo(deps.faultsDrained, now)) ||
        inWeek.some((f) => f.status !== "final")
      ) {
        return {
          weekId: p.weekId,
          points: 0,
          carriedInVnd: 0,
          rawPenaltyVnd: 0,
          issuedVnd: 0,
          carryOutVnd: 0,
          penaltyId: null,
          duplicate: false,
          waiting: true,
        };
      }
      const counted = inWeek.filter(countsTowardWeek);
      const points = counted.reduce((sum, f) => sum + f.points, 0);
      const carriedInVnd = await deps.weeklyStore.carriedInto(userId, p.firstDay);
      const result = computeWeeklyPenalty({ points, carriedDebtVnd: carriedInVnd }, settings);
      const record: WeeklyPenaltyRecord = {
        id: newId(),
        weekId: p.weekId,
        firstDay: p.firstDay,
        sourceEventId: event.id,
        computedAt: now.toISOString(),
        points,
        faultIds: counted.map((f) => f.id),
        thresholds: settings.thresholds,
        weeklyCapVnd: settings.weeklyCapVnd,
        ...(signed ? { contractId: signed.contractId } : {}),
        carriedInVnd,
        rawPenaltyVnd: result.rawPenaltyVnd,
        issuedVnd: result.issuedVnd,
        carryOutVnd: result.carryOutVnd,
        penaltyId: null,
      };
      const inserted = await deps.weeklyStore.insertOnce(userId, record);
      const stored = await deps.weeklyStore.find(userId, p.weekId);
      // A concurrent close of another week id took this first day.
      if (!stored) return settledElsewhere(p.weekId);
      await issue(userId, stored, now);
      return view((await deps.weeklyStore.find(userId, p.weekId))!, !inserted);
    }
  }
}

export type WeeklyPenaltyService = ReturnType<typeof createWeeklyPenaltyService>;
