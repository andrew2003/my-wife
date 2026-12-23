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
import type { Awaitable } from "./keyed-queue";
import {
  DeferredWeeks,
  faultsReadUpTo,
  userWeekWindow,
  weekIdOf,
  weekWindow,
} from "./weekly-fault-penalty";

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
};

export const DEFAULT_REWARD_SETTINGS: RewardSettings = {
  cleanStreakDays: SETTINGS["reward.clean_streak_days"].default,
  unlockAmountVnd: SETTINGS["reward.unlock_amount_vnd"].default,
  categoryId: null,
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
  /** Atomically inserts unless (user, weekId) exists; returns whether it did. */
  insertOnce(userId: string, record: RewardWeekRecord): Awaitable<boolean>;
  markPublished(userId: string, weekId: string): Awaitable<void>;
  /** Keeps a `week.closed` whose faults are not all `final`; one per user and week. */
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
  insertOnce(userId: string, record: RewardWeekRecord) {
    if (this.find(userId, record.weekId)) return false;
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

/** The unlocked weeks, newest first, each with the days of the streak that earned it. */
export function listUnlockedRewards(records: readonly RewardWeekRecord[]) {
  const sorted = [...records].sort((a, b) => (a.firstDay < b.firstDay ? -1 : 1));
  const items: {
    weekId: string;
    unlockedAt: string;
    streakDays: number;
    amountVnd: number;
    categoryId: string | null;
  }[] = [];
  sorted.forEach((record, i) => {
    if (!record.unlocked || !record.event) return;
    let weeks = 1;
    for (let j = i - 1; j >= 0; j -= 1) {
      const earlier = sorted[j]!;
      const next = sorted[j + 1]!;
      const adjacent =
        Date.parse(`${earlier.firstDay}T00:00:00.000Z`) + DAYS_PER_WEEK * DAY_MS ===
        Date.parse(`${next.firstDay}T00:00:00.000Z`);
      if (!(earlier.clean || earlier.neutral) || earlier.unlocked || !adjacent) break;
      if (!earlier.neutral) weeks += 1;
    }
    const payload = record.event.payload as EventPayload<"reward.unlocked">;
    items.push({
      weekId: record.weekId,
      unlockedAt: record.event.occurredAt,
      streakDays: weeks * DAYS_PER_WEEK,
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
  /** True while a fault of the week is not `final`: the week is judged later. */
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
  /** `calendar.time_zone` of the user; the week is seven UTC days from `firstDay` when absent. */
  readTimeZone?: (userId: string) => Promise<string>;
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

  async function publishOwed(userId: string, record: RewardWeekRecord) {
    if (!record.event || record.published) return;
    try {
      await deps.publish?.(record.event);
      await deps.store.markPublished(userId, record.weekId);
    } catch (err) {
      deps.onPublishError?.(err);
    }
  }

  return {
    /**
     * Consumes `week.closed`: once every fault of the week is `final`, a week with no counting
     * fault points (outcomes `accepted` and `waived_system` do not count) is clean, unless it
     * overlaps a special-mode period: then it is neutral and the streak is unchanged. Once the clean
     * streak covers `reward.clean_streak_days` it emits `reward.unlocked` with
     * `reward.unlock_amount_vnd`. Once per (user, week); a redelivery only retries a
     * publish that failed. The reward only unlocks money: the bot never moves it.
     */
    async onWeekClosed(event: EventEnvelope, now: Date): Promise<RewardResult> {
      const result = await judge(event, now);
      if (result.waiting) await deps.store.defer(event);
      else await deps.store.undefer(event.userId, weekIdOf(event));
      return result;
    },

    /** Judges every waiting week whose faults are all `final` by now. */
    async runDeferred(now: Date): Promise<RewardResult[]> {
      const done: RewardResult[] = [];
      for (const event of await deps.store.deferred()) {
        const result = await judge(event, now);
        if (result.waiting) continue;
        await deps.store.undefer(event.userId, weekIdOf(event));
        done.push(result);
      }
      return done;
    },
  };

  async function judge(event: EventEnvelope, now: Date): Promise<RewardResult> {
    {
      const { userId } = event;
      const p = event.payload as EventPayload<"week.closed">;
      const existing = await deps.store.find(userId, p.weekId);
      if (existing) {
        await publishOwed(userId, existing);
        return {
          weekId: p.weekId,
          clean: existing.clean,
          unlocked: existing.unlocked,
          duplicate: true,
          waiting: false,
        };
      }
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
      if (
        !(await faultsReadUpTo(deps.faultsDrained, now)) ||
        inWeek.some((f) => f.status !== "final")
      ) {
        return { weekId: p.weekId, clean: false, unlocked: false, duplicate: false, waiting: true };
      }
      const faultIdsConsidered = inWeek
        .filter((f) => countsTowardWeek(f) && f.points > 0)
        .map((f) => f.id);
      const specialPeriodIds = overlappingSpecialPeriods(
        from,
        to,
        await deps.faultStore.listSpecialPeriods(userId),
      ).map((s: SpecialPeriod) => s.id);
      const neutral = specialPeriodIds.length > 0;
      const clean = !neutral && faultIdsConsidered.length === 0;
      const prev = await deps.store.previous(userId, p.firstDay);
      // Only the directly preceding week continues a streak; a skipped week breaks it.
      const contiguous =
        prev !== undefined &&
        Date.parse(`${prev.firstDay}T00:00:00.000Z`) + DAYS_PER_WEEK * DAY_MS ===
          Date.parse(`${p.firstDay}T00:00:00.000Z`);
      const { unlock, cleanWeeks } = evaluateReward({
        clean,
        neutral,
        priorCleanWeeks: contiguous ? carriedCleanWeeks(prev) : 0,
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
        event: rewardEvent,
        published: false,
      };
      const inserted = await deps.store.insertOnce(userId, record);
      await publishOwed(userId, (await deps.store.find(userId, p.weekId))!);
      return { weekId: p.weekId, clean, unlocked: unlock, duplicate: !inserted, waiting: false };
    }
  }
}

export type RewardService = ReturnType<typeof createRewardService>;
