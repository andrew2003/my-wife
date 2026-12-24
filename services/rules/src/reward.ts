import {
  EVENT_SCHEMA_VERSION,
  SETTINGS,
  type EventEnvelope,
  type EventPayload,
} from "@my-wife/contracts";
import type { SignedTerms } from "./contract";
import {
  countsTowardWeek,
  overlappingSpecialPeriods,
  type FaultStore,
  type SpecialPeriod,
} from "./fault";
import { createKeyedQueue, type Awaitable } from "./keyed-queue";
import {
  DeferredWeeks,
  faultsReadUpTo,
  userWeekWindow,
  weekIdOf,
  weekWindow,
} from "./weekly-fault-penalty";
import type { WeekZone } from "./user-week";

/** Days in one closed week; the streak is counted in whole weeks. */
const DAYS_PER_WEEK = 7;
const DAY_MS = 24 * 3_600_000;

export type RewardSettings = {
  /** `reward.clean_streak_days`. */
  cleanStreakDays: number;
  /** `reward.unlock_amount_vnd`. */
  unlockAmountVnd: number;
  /** Where the reward goes: a `want` category id, or null for the penalty fund. */
  categoryId: string | null;
  /** `fault.clean_week_clears_points`; the registry default when absent. */
  cleanWeekClearsPoints?: boolean;
};

export const DEFAULT_REWARD_SETTINGS: RewardSettings = {
  cleanStreakDays: SETTINGS["reward.clean_streak_days"].default,
  unlockAmountVnd: SETTINGS["reward.unlock_amount_vnd"].default,
  categoryId: null,
  cleanWeekClearsPoints: SETTINGS["fault.clean_week_clears_points"].default,
};

/**
 * Pure rule. A clean week extends the streak by one week; a week with counting fault points resets
 * it. The reward unlocks once the streak covers `cleanStreakDays`, and the streak then starts
 * again so the same weeks never pay twice. A neutral (special-mode) week leaves the streak as it
 * was, whatever its faults.
 */
export function evaluateReward(input: {
  clean: boolean;
  neutral?: boolean;
  priorCleanWeeks: number;
  settings: Pick<RewardSettings, "cleanStreakDays">;
}): { unlock: boolean; cleanWeeks: number } {
  if (input.neutral) return { unlock: false, cleanWeeks: input.priorCleanWeeks };
  if (!input.clean) return { unlock: false, cleanWeeks: 0 };
  const weeks = input.priorCleanWeeks + 1;
  if (weeks * DAYS_PER_WEEK >= input.settings.cleanStreakDays) {
    return { unlock: true, cleanWeeks: 0 };
  }
  return { unlock: false, cleanWeeks: weeks };
}

/**
 * Pure rule (spec 12 section 3, rule 5) for the accumulated fault points after one judged week: a
 * clean week clears what earlier weeks left, when the setting says so; any other week adds its
 * own points. The balance is informational: weekly penalties count each week's faults only.
 */
export function clearPoints(input: {
  priorPoints: number;
  weekPoints: number;
  clean: boolean;
  clearsOnCleanWeek: boolean;
}): { cleared: number; after: number } {
  const total = input.priorPoints + input.weekPoints;
  const cleared = input.clean && input.clearsOnCleanWeek ? total : 0;
  return { cleared, after: total - cleared };
}

/** One state of the accumulated points after a week. */
export type PointBalance = {
  at: string;
  /** The event that led to this state. */
  sourceEventId: string;
  before: number;
  cleared: number;
  after: number;
};

export type RewardWeekRecord = {
  weekId: string;
  firstDay: string;
  clean: boolean;
  /** The week overlaps a special-mode period: neither clean nor dirty. Absent on older rows. */
  neutral?: boolean;
  /** Audit trail: the periods that made the week neutral. */
  specialPeriodIds?: string[];
  unlocked: boolean;
  /** Clean weeks in the running streak after this week. */
  cleanWeeks: number;
  /** Counting fault points of the week. Absent on weeks judged before the balance was kept. */
  weekPoints?: number;
  /** Audit trail of the accumulated points after this week; the last entry is current. */
  pointLedger?: readonly PointBalance[];
  /** Audit trail: each later change of the judgement, with what it was before. */
  rejudgments?: readonly {
    at: string;
    sourceEventId: string;
    periodId: string;
    before: { clean: boolean; neutral: boolean; cleanWeeks: number };
  }[];
  /** Clean weeks of the streak that earned the reward, kept before an earlier week is re-judged. */
  unlockedStreakWeeks?: number;
  /** Audit trail: the settings in force and the ids of the faults that made the week dirty. */
  settingsSnapshot: RewardSettings;
  faultIdsConsidered: string[];
  /** The reward event as it goes out; null when nothing was unlocked. */
  event: EventEnvelope | null;
  published: boolean;
};

export interface RewardStore {
  find(userId: string, weekId: string): Awaitable<RewardWeekRecord | undefined>;
  /** Newest stored week that starts before `firstDay`. */
  previous(userId: string, firstDay: string): Awaitable<RewardWeekRecord | undefined>;
  /** Every stored week of the user, oldest first. */
  list(userId: string): Awaitable<readonly RewardWeekRecord[]>;
  /** The record that judged the week starting on `firstDay`, under whatever week id. */
  findByFirstDay(userId: string, firstDay: string): Awaitable<RewardWeekRecord | undefined>;
  /**
   * Atomically inserts unless the user has a record with its week id or its first day; returns
   * whether it did.
   */
  insertOnce(userId: string, record: RewardWeekRecord): Awaitable<boolean>;
  markPublished(userId: string, weekId: string): Awaitable<void>;
  /** Replaces the stored weeks of the same ids, all or none. */
  rewrite(userId: string, records: readonly RewardWeekRecord[]): Awaitable<void>;
  /** Keeps a `week.closed` that cannot be judged yet; one per user and week. */
  defer(event: EventEnvelope): Awaitable<void>;
  undefer(userId: string, weekId: string): Awaitable<void>;
  /** Every waiting week close, oldest week first. */
  deferred(): Awaitable<readonly EventEnvelope[]>;
}

export class InMemoryRewardStore implements RewardStore {
  private readonly rows = new Map<string, RewardWeekRecord[]>();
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
  find(userId: string, weekId: string) {
    return this.rows.get(userId)?.find((r) => r.weekId === weekId);
  }
  previous(userId: string, firstDay: string) {
    return (this.rows.get(userId) ?? [])
      .filter((r) => r.firstDay < firstDay)
      .sort((a, b) => (a.firstDay < b.firstDay ? -1 : 1))
      .at(-1);
  }
  list(userId: string) {
    return [...(this.rows.get(userId) ?? [])].sort((a, b) => (a.firstDay < b.firstDay ? -1 : 1));
  }
  findByFirstDay(userId: string, firstDay: string) {
    return this.rows.get(userId)?.find((r) => r.firstDay === firstDay);
  }
  insertOnce(userId: string, record: RewardWeekRecord) {
    if (this.find(userId, record.weekId) || this.findByFirstDay(userId, record.firstDay))
      return false;
    const list = this.rows.get(userId) ?? [];
    list.push(Object.freeze(record));
    this.rows.set(userId, list);
    return true;
  }
  markPublished(userId: string, weekId: string) {
    const list = this.rows.get(userId) ?? [];
    const i = list.findIndex((r) => r.weekId === weekId);
    if (i >= 0) list[i] = Object.freeze({ ...list[i]!, published: true });
  }
  rewrite(userId: string, records: readonly RewardWeekRecord[]) {
    const list = this.rows.get(userId) ?? [];
    for (const record of records) {
      const i = list.findIndex((r) => r.weekId === record.weekId);
      if (i >= 0) list[i] = Object.freeze(record);
    }
  }
}

export type RewardProgressInput = {
  /** Stored weeks of the user. */
  records: readonly RewardWeekRecord[];
  /** First local day of the running week and of the one before it. */
  runningFirstDay: string;
  priorFirstDay: string;
  /** Start of the running week. */
  weekStart: Date;
  now: Date;
  /** `occurredAt` of the running week's faults that count toward the week (points above zero). */
  countingFaultTimes: readonly Date[];
  /** The running week overlaps a special-mode period. */
  runningWeekNeutral?: boolean;
  settings: RewardSettings;
};

/** Clean weeks a stored week hands on to the next one; a neutral week carries what it received. */
export function carriedCleanWeeks(record: RewardWeekRecord | undefined): number {
  return record && (record.clean || record.neutral) ? record.cleanWeeks : 0;
}

/**
 * Pure rule for the streak shown on the budget page. Whole clean weeks come from the stored week
 * directly before the running one; the running week adds the full days since its start, or since
 * the end of the day of its last counting fault, which also drops the whole weeks. Only
 * `wholeWeeks` counts for the bonus money; `streakDays` is display only. A neutral running week
 * adds no days and drops nothing.
 */
export function computeRewardProgress(input: RewardProgressInput) {
  const previous = input.records.find((r) => r.firstDay === input.priorFirstDay);
  const lastFault = input.countingFaultTimes.reduce<number | null>(
    (max, t) => (max === null || t.getTime() > max ? t.getTime() : max),
    null,
  );
  const start = input.weekStart.getTime();
  let wholeWeeks = carriedCleanWeeks(previous);
  let base = start;
  if (input.runningWeekNeutral) {
    base = input.now.getTime();
  } else if (lastFault !== null) {
    wholeWeeks = 0;
    base = start + (Math.floor((lastFault - start) / DAY_MS) + 1) * DAY_MS;
  }
  const runningWeekCleanDays = Math.max(0, Math.floor((input.now.getTime() - base) / DAY_MS));
  return {
    streakDays: wholeWeeks * DAYS_PER_WEEK + runningWeekCleanDays,
    wholeWeeks,
    runningWeekCleanDays,
    runningWeekFirstDay: input.runningFirstDay,
    nextUnlockDays: input.settings.cleanStreakDays,
    amountVnd: input.settings.unlockAmountVnd,
    categoryId: input.settings.categoryId,
  };
}

const startOfDay = (firstDay: string) => Date.parse(`${firstDay}T00:00:00.000Z`);

/** Only the directly preceding week continues a streak; a skipped week breaks it. */
function continues(earlier: RewardWeekRecord | undefined, firstDay: string): boolean {
  return (
    earlier !== undefined &&
    startOfDay(earlier.firstDay) + DAYS_PER_WEEK * DAY_MS === startOfDay(firstDay)
  );
}

/** Clean weeks of the streak that ends at `sorted[i]`, an unlocked week. */
function earnedWeeks(sorted: readonly RewardWeekRecord[], i: number): number {
  const kept = sorted[i]!.unlockedStreakWeeks;
  if (kept !== undefined) return kept;
  let weeks = 1;
  for (let j = i - 1; j >= 0; j -= 1) {
    const earlier = sorted[j]!;
    const adjacent = continues(earlier, sorted[j + 1]!.firstDay);
    if (!(earlier.clean || earlier.neutral) || earlier.unlocked || !adjacent) break;
    if (!earlier.neutral) weeks += 1;
  }
  return weeks;
}

const oldestFirst = (records: readonly RewardWeekRecord[]) =>
  [...records].sort((a, b) => (a.firstDay < b.firstDay ? -1 : 1));

/**
 * Pure rule for a special-mode period declared after weeks were judged: the covered weeks become
 * neutral and the streak is counted again from the first of them. An unlocked week keeps its
 * reward, and no reward is unlocked for a past week: a streak that now covers the threshold pays
 * with the next judged clean week. Returns only the weeks that change; a repeat returns none.
 */
export function rejudgeWeeks(input: {
  records: readonly RewardWeekRecord[];
  /** Ids of the judged weeks the period overlaps. */
  covered: ReadonlySet<string>;
  periodId: string;
  sourceEventId: string;
  at: Date;
}): RewardWeekRecord[] {
  const sorted = oldestFirst(input.records);
  const first = sorted.findIndex((r) => input.covered.has(r.weekId));
  if (first < 0) return [];
  const next = [...sorted];
  const changed = new Set<number>();
  for (let i = first; i < sorted.length; i += 1) {
    const record = sorted[i]!;
    if (record.unlocked) continue;
    const covered = input.covered.has(record.weekId);
    const neutral = covered || record.neutral === true;
    const clean = !neutral && record.clean;
    const earlier = next[i - 1];
    const { cleanWeeks } = evaluateReward({
      clean,
      neutral,
      priorCleanWeeks: continues(earlier, record.firstDay) ? carriedCleanWeeks(earlier) : 0,
      settings: { cleanStreakDays: Number.POSITIVE_INFINITY },
    });
    const periodIds = record.specialPeriodIds ?? [];
    const newPeriod = covered && !periodIds.includes(input.periodId);
    if (!newPeriod && cleanWeeks === record.cleanWeeks) continue;
    changed.add(i);
    next[i] = {
      ...record,
      clean,
      neutral,
      cleanWeeks,
      ...(newPeriod ? { specialPeriodIds: [...periodIds, input.periodId] } : {}),
      rejudgments: [
        ...(record.rejudgments ?? []),
        {
          at: input.at.toISOString(),
          sourceEventId: input.sourceEventId,
          periodId: input.periodId,
          before: {
            clean: record.clean,
            neutral: record.neutral === true,
            cleanWeeks: record.cleanWeeks,
          },
        },
      ],
    };
  }
  if (changed.size === 0) return [];
  // What an earlier unlock showed must not shrink with the weeks before it.
  sorted.forEach((record, i) => {
    if (!record.unlocked || record.unlockedStreakWeeks !== undefined) return;
    changed.add(i);
    next[i] = { ...record, unlockedStreakWeeks: earnedWeeks(sorted, i) };
  });
  return [...changed].sort((a, b) => a - b).map((i) => next[i]!);
}

/**
 * Pure rule: the accumulated points of the stored weeks, counted in week order so that a week
 * judged late takes its place. Weeks judged before the balance was kept hold no points. Returns
 * only the weeks whose balance changes, each with a new audit entry; a repeat returns none.
 */
export function rebalancePoints(input: {
  records: readonly RewardWeekRecord[];
  sourceEventId: string;
  at: Date;
}): RewardWeekRecord[] {
  let priorPoints = 0;
  const changed: RewardWeekRecord[] = [];
  for (const record of oldestFirst(input.records)) {
    // A week without points and without an entry has nothing to keep current.
    if (record.weekPoints === undefined && !record.pointLedger && priorPoints === 0) continue;
    const { cleared, after } = clearPoints({
      priorPoints,
      weekPoints: record.weekPoints ?? 0,
      clean: record.clean,
      clearsOnCleanWeek:
        record.settingsSnapshot.cleanWeekClearsPoints ??
        SETTINGS["fault.clean_week_clears_points"].default,
    });
    const last = record.pointLedger?.at(-1);
    if (last?.before !== priorPoints || last.cleared !== cleared || last.after !== after) {
      const entry = {
        at: input.at.toISOString(),
        sourceEventId: input.sourceEventId,
        before: priorPoints,
        cleared,
        after,
      };
      changed.push({ ...record, pointLedger: [...(record.pointLedger ?? []), entry] });
    }
    priorPoints = after;
  }
  return changed;
}

/** The unlocked weeks, newest first, each with the days of the streak that earned it. */
export function listUnlockedRewards(records: readonly RewardWeekRecord[]) {
  const sorted = oldestFirst(records);
  const items: {
    weekId: string;
    unlockedAt: string;
    streakDays: number;
    amountVnd: number;
    categoryId: string | null;
  }[] = [];
  sorted.forEach((record, i) => {
    if (!record.unlocked || !record.event) return;
    const payload = record.event.payload as EventPayload<"reward.unlocked">;
    items.push({
      weekId: record.weekId,
      unlockedAt: record.event.occurredAt,
      streakDays: earnedWeeks(sorted, i) * DAYS_PER_WEEK,
      amountVnd: payload.amountVnd,
      categoryId: payload.categoryId,
    });
  });
  return items.reverse();
}

export type RewardResult = {
  weekId: string;
  clean: boolean;
  unlocked: boolean;
  duplicate: boolean;
  /** True while the week runs or a fault of it is not `final`: the week is judged later. */
  waiting: boolean;
};

export type RewardServiceDeps = {
  faultStore: Pick<FaultStore, "list" | "listSpecialPeriods">;
  store: RewardStore;
  /** Reward settings in force for the user; registry defaults when absent. */
  readSettings?: (userId: string, at: Date) => Promise<RewardSettings>;
  /** Terms signed for the week's cycle; they win over the current settings. */
  signedTermsOfWeek?: (
    userId: string,
    week: { firstDay: string; end: Date },
  ) => Promise<SignedTerms | undefined>;
  /**
   * `calendar.time_zone` of the user, with the zone a running week still keeps after a change;
   * the week is seven UTC days from `firstDay` when absent.
   */
  readTimeZone?: (userId: string) => Promise<string | WeekZone>;
  /** Whether the fault stream is read up to a time; the week waits while it is not. */
  faultsDrained?: (upTo: Date) => Promise<boolean>;
  publish?: (event: EventEnvelope) => void | Promise<void>;
  onPublishError?: (err: unknown) => void;
};

/** The signed reward values, when the week's cycle has them, over the current settings. */
export function withSignedReward(
  current: RewardSettings,
  signed: SignedTerms | undefined,
): RewardSettings {
  if (!signed) return current;
  const { cleanStreakDays, unlockAmountVnd } = signed;
  return { ...current, cleanStreakDays, unlockAmountVnd };
}

/** Every method takes `now`; nothing here reads the system clock. */
export function createRewardService(deps: RewardServiceDeps) {
  const readSettings = deps.readSettings ?? (async () => DEFAULT_REWARD_SETTINGS);

  // A week being judged and a period arriving for it must not interleave.
  const oneAtATime = createKeyedQueue();
  const judgeInTurn = (event: EventEnvelope, now: Date) =>
    oneAtATime(event.userId, () => judge(event, now));

  async function publishOwed(userId: string, record: RewardWeekRecord) {
    if (!record.event || record.published) return;
    try {
      await deps.publish?.(record.event);
      await deps.store.markPublished(userId, record.weekId);
    } catch (err) {
      deps.onPublishError?.(err);
    }
  }

  /** Brings the stored point balances up to date; safe to repeat. */
  async function settlePoints(userId: string, sourceEventId: string, now: Date) {
    const records = await deps.store.list(userId);
    const changed = rebalancePoints({ records, sourceEventId, at: now });
    if (changed.length > 0) await deps.store.rewrite(userId, changed);
  }

  /** The first day was judged under another week id: nothing is judged or unlocked. */
  const judgedElsewhere = (weekId: string): RewardResult => ({
    weekId,
    clean: false,
    unlocked: false,
    duplicate: true,
    waiting: false,
  });

  return {
    /**
     * Consumes `week.closed`: once the user's week has ended and every fault of it is `final`,
     * a week with no counting
     * fault points (outcomes `accepted` and `waived_system` do not count) is clean, unless it
     * overlaps a special-mode period: then it is neutral and the streak is unchanged. Once the clean
     * streak covers `reward.clean_streak_days` it emits `reward.unlocked` with
     * `reward.unlock_amount_vnd`. Once per user and first day; a redelivery only retries a
     * publish that failed. The reward only unlocks money: the bot never moves it.
     */
    async onWeekClosed(event: EventEnvelope, now: Date): Promise<RewardResult> {
      const result = await judgeInTurn(event, now);
      if (result.waiting) await deps.store.defer(event);
      else await deps.store.undefer(event.userId, weekIdOf(event));
      return result;
    },

    /** Judges every waiting week that has ended with all faults `final`. */
    async runDeferred(now: Date): Promise<RewardResult[]> {
      const done: RewardResult[] = [];
      for (const event of await deps.store.deferred()) {
        const result = await judgeInTurn(event, now);
        if (result.waiting) continue;
        await deps.store.undefer(event.userId, weekIdOf(event));
        done.push(result);
      }
      return done;
    },

    /**
     * Consumes `special_mode.started` once the period is stored: the weeks already judged that it
     * overlaps become neutral for the streak from now on. Idempotent. Returns how many weeks
     * changed.
     */
    onSpecialPeriod(
      userId: string,
      period: SpecialPeriod,
      sourceEventId: string,
      now: Date,
    ): Promise<{ rejudged: number }> {
      return oneAtATime(userId, async () => {
        const records = await deps.store.list(userId);
        const zone = await deps.readTimeZone?.(userId);
        const covered = new Set(
          records
            .filter(({ firstDay }) => {
              const { from, to } = zone ? userWeekWindow(firstDay, zone) : weekWindow(firstDay);
              return overlappingSpecialPeriods(from, to, [period]).length > 0;
            })
            .map((r) => r.weekId),
        );
        const changed = rejudgeWeeks({
          records,
          covered,
          periodId: period.id,
          sourceEventId,
          at: now,
        });
        if (changed.length > 0) await deps.store.rewrite(userId, changed);
        await settlePoints(userId, sourceEventId, now);
        return { rejudged: changed.length };
      });
    },
  };

  async function judge(event: EventEnvelope, now: Date): Promise<RewardResult> {
    {
      const { userId } = event;
      const p = event.payload as EventPayload<"week.closed">;
      const existing = await deps.store.find(userId, p.weekId);
      const settled = await deps.store.findByFirstDay(userId, p.firstDay);
      if (existing) {
        await settlePoints(userId, event.id, now);
        // A second row of one first day, stored before the constraint, pays nothing new.
        if (settled?.weekId === p.weekId) await publishOwed(userId, existing);
        return {
          weekId: p.weekId,
          clean: existing.clean,
          unlocked: existing.unlocked,
          duplicate: true,
          waiting: false,
        };
      }
      if (settled) return judgedElsewhere(p.weekId);
      const zone = await deps.readTimeZone?.(userId);
      const { from, to } = zone ? userWeekWindow(p.firstDay, zone) : weekWindow(p.firstDay);
      const settings = withSignedReward(
        await readSettings(userId, now),
        await deps.signedTermsOfWeek?.(userId, { firstDay: p.firstDay, end: to }),
      );
      const inWeek = (await deps.faultStore.list(userId)).filter((f) => {
        const t = Date.parse(f.occurredAt);
        return t >= from.getTime() && t < to.getTime();
      });
      // A week still running where the user lives is never judged, whenever its close arrives.
      if (
        now < to ||
        !(await faultsReadUpTo(deps.faultsDrained, now)) ||
        inWeek.some((f) => f.status !== "final")
      ) {
        return { weekId: p.weekId, clean: false, unlocked: false, duplicate: false, waiting: true };
      }
      const counted = inWeek.filter((f) => countsTowardWeek(f) && f.points > 0);
      const faultIdsConsidered = counted.map((f) => f.id);
      const specialPeriodIds = overlappingSpecialPeriods(
        from,
        to,
        await deps.faultStore.listSpecialPeriods(userId),
      ).map((s: SpecialPeriod) => s.id);
      const neutral = specialPeriodIds.length > 0;
      const clean = !neutral && faultIdsConsidered.length === 0;
      const prev = await deps.store.previous(userId, p.firstDay);
      const { unlock, cleanWeeks } = evaluateReward({
        clean,
        neutral,
        priorCleanWeeks: continues(prev, p.firstDay) ? carriedCleanWeeks(prev) : 0,
        settings,
      });
      const rewardEvent = unlock
        ? ({
            id: `reward-unlocked-${p.weekId}`,
            type: "reward.unlocked",
            userId,
            occurredAt: now.toISOString(),
            schemaVersion: EVENT_SCHEMA_VERSION,
            payload: {
              amountVnd: settings.unlockAmountVnd,
              categoryId: settings.categoryId,
            } satisfies EventPayload<"reward.unlocked">,
          } as EventEnvelope)
        : null;
      const record: RewardWeekRecord = {
        weekId: p.weekId,
        firstDay: p.firstDay,
        clean,
        neutral,
        specialPeriodIds,
        unlocked: unlock,
        cleanWeeks,
        settingsSnapshot: { ...settings },
        faultIdsConsidered,
        weekPoints: counted.reduce((sum, f) => sum + f.points, 0),
        event: rewardEvent,
        published: false,
      };
      const inserted = await deps.store.insertOnce(userId, record);
      const stored = await deps.store.find(userId, p.weekId);
      // A concurrent close of another week id took this first day.
      if (!stored) return judgedElsewhere(p.weekId);
      await settlePoints(userId, event.id, now);
      await publishOwed(userId, stored);
      return { weekId: p.weekId, clean, unlocked: unlock, duplicate: !inserted, waiting: false };
    }
  }
}

export type RewardService = ReturnType<typeof createRewardService>;
