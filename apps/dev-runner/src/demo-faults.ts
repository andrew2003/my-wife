import type { EventEnvelope, EvidenceKind, FaultType, SettingKey } from "@my-wife/contracts";
import {
  DEFAULT_FAULT_SETTINGS,
  blockFacts,
  scoreFault,
  type CycleContractStore,
  type ContractStore,
  type FaultLedgerEntry,
  type FaultStore,
  type PenaltyDebtStore,
  type RewardSettings,
  type RewardStore,
} from "@my-wife/rules";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** The demo user keeps the default zone, Asia/Ho_Chi_Minh, which has no daylight saving. */
const ZONE_OFFSET_MS = 7 * 60 * MINUTE_MS;

/**
 * The user settings the faults and penalties tab of the canvas shows (Q-0034 AX and AY, answer
 * A): the three penalty tiers, the weekly cap, the 14-day reward milestone and the one stored
 * unlock condition of the penalty savings fund. Business numbers stay settings; the demo only
 * gives them the canvas values.
 */
export const DEMO_FAULT_SETTINGS = {
  "fault.thresholds": [
    { points: 3, amountVnd: 50_000 },
    { points: 6, amountVnd: 100_000 },
    { points: 10, amountVnd: 200_000 },
  ],
  "penalty.weekly_cap_vnd": 200_000,
  "reward.clean_streak_days": 14,
  "reward.unlock_amount_vnd": 200_000,
  "contract.penalty_savings_unlock": { date: "2027-03-31" },
} as const satisfies Partial<Record<SettingKey, unknown>>;

/** Id of the made-up receipt that paid the penalty of week 19 - 25/10. */
export const DEMO_PAID_PENALTY_RECEIPT_ID = "0190a0a0-0000-7000-8000-00000000f002";

/** The local Monday 00:00 of the week of `at`, as a "local as UTC" millisecond count. */
function localMonday(at: Date): number {
  const day = Math.floor((at.getTime() + ZONE_OFFSET_MS) / DAY_MS) * DAY_MS;
  return day - ((new Date(day).getUTCDay() + 6) % 7) * DAY_MS;
}

/** The instant of local `hh:mm` on `dayOffset` days after the local Monday `monday`. */
function instant(monday: number, dayOffset: number, hhmm: string): Date {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return new Date(monday + dayOffset * DAY_MS + (h * 60 + m) * MINUTE_MS - ZONE_OFFSET_MS);
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The Monday of a demo week, `weeksBack` weeks before the running one (UTC-midnight form). */
export function demoWeekFirstDay(now: Date, weeksBack: number): string {
  return isoDay(localMonday(now) - weeksBack * 7 * DAY_MS);
}

type Text = Record<"vi" | "en", string>;

/** Demo data, not interface text: reasons and block titles are stored content of the user. */
const TEXT = {
  deepWork: { vi: "Khối làm việc sâu", en: "Deep work block" },
  wakeUp: { vi: "Giờ thức dậy", en: "Wake-up time" },
  overslept: { vi: "ngủ quên", en: "I overslept" },
  documents: {
    vi: "sang phòng bên lấy tài liệu theo yêu cầu của sếp",
    en: "I went next door to fetch documents my boss asked for",
  },
  familyCall: { vi: "nghe điện thoại gia đình", en: "I took a call from my family" },
  lateNight: { vi: "thức khuya hôm trước", en: "I stayed up late the night before" },
  outage: { vi: "Mất kết nối do sự cố hệ thống", en: "Connection lost during a system outage" },
} satisfies Record<string, Text>;

interface FaultSpec {
  /** Weeks before the running week. */
  weeksBack: number;
  /** Days after the Monday of that week. */
  day: number;
  /** Local time the fault was seen; the block facts use `expected` and `actual` when given. */
  at: string;
  block?: { title: Text; expected: string; actual: string | null };
  type: FaultType;
  /** How far the fault got: the states of the four-step flow. */
  state: "pending_reason" | "recorded" | "under_review" | "final";
  /** A final fault the system waived; every other final fault is kept. */
  waived?: true;
  reason?: Text;
  evidence?: { kind: EvidenceKind; count: number };
}

/**
 * The 14 faults of the tab, one fault per violation (Q-0034 BB, answer A): three of the running
 * week (one in each open state), three of week 02 - 08/11, six of week 19 - 25/10 (four tab-away
 * and two late-sleep, six points in all) one system fault of week 12 - 18/10 that was waived and one kept fault of week 28/09 - 04/10.
 */
const FAULTS: readonly FaultSpec[] = [
  // The running week: awaiting a reason, under review and recorded, newest first.
  {
    weeksBack: 0,
    day: 5,
    at: "09:20",
    block: { title: TEXT.deepWork, expected: "09:20", actual: "09:26" },
    type: "tab_away",
    state: "pending_reason",
  },
  {
    weeksBack: 0,
    day: 3,
    at: "09:41",
    block: { title: TEXT.deepWork, expected: "09:41", actual: "09:50" },
    type: "no_face",
    state: "under_review",
    reason: TEXT.documents,
    evidence: { kind: "message", count: 1 },
  },
  {
    weeksBack: 0,
    day: 1,
    at: "09:12",
    block: { title: TEXT.deepWork, expected: "09:00", actual: "09:12" },
    type: "late_start",
    state: "recorded",
    reason: TEXT.overslept,
  },
  // Week 02 - 08/11: four points, the first tier.
  {
    weeksBack: 3,
    day: 1,
    at: "09:25",
    block: { title: TEXT.deepWork, expected: "09:00", actual: "09:25" },
    type: "late_start",
    state: "final",
  },
  {
    weeksBack: 3,
    day: 3,
    at: "10:02",
    block: { title: TEXT.deepWork, expected: "10:02", actual: "10:14" },
    type: "no_face",
    state: "final",
    reason: TEXT.familyCall,
  },
  {
    weeksBack: 3,
    day: 5,
    // No wake-up photo came (Q-BH): the routine fault the Routines screen names.
    at: "06:45",
    block: { title: TEXT.wakeUp, expected: "06:30", actual: null },
    type: "wake_late",
    state: "final",
    reason: TEXT.lateNight,
  },
  // Week 19 - 25/10: four tab-away and two late-sleep faults, six points, the second tier.
  ...[
    [0, "10:05", "10:09"],
    [1, "14:30", "14:37"],
    [3, "09:50", "09:55"],
    [4, "15:20", "15:26"],
  ].map(([day, from, to]): FaultSpec => ({
    weeksBack: 5,
    day: day as number,
    at: from as string,
    block: { title: TEXT.deepWork, expected: from as string, actual: to as string },
    type: "tab_away",
    state: "final",
  })),
  ...[2, 5].map((day): FaultSpec => ({
    weeksBack: 5,
    day,
    at: "23:30",
    type: "bedtime_missed",
    state: "final",
  })),
  // Week 28/09 - 04/10: one tab-away fault kept at one point, the week of the oldest row (B-91).
  {
    weeksBack: 8,
    day: 2,
    at: "10:30",
    block: { title: TEXT.deepWork, expected: "10:30", actual: "10:35" },
    type: "tab_away",
    state: "final",
  },
  // Week 12 - 18/10: a heartbeat gap during an outage, waived by the system.
  {
    weeksBack: 6,
    day: 2,
    at: "14:10",
    block: { title: TEXT.deepWork, expected: "14:10", actual: "14:18" },
    type: "heartbeat_lost",
    state: "final",
    waived: true,
  },
];

export interface DemoFault {
  entry: FaultLedgerEntry;
  /** When each step happened, so the audit trail reads in order. */
  recordedAt: Date;
  finalAt: Date;
}

/** Pure: the faults of the tab for the demo clock; the same `now` always gives the same faults. */
export function buildDemoFaults(now: Date, locale: "vi" | "en"): DemoFault[] {
  const thisMonday = localMonday(now);
  const counters = new Map<number, number>();
  return FAULTS.map((spec) => {
    const monday = thisMonday - spec.weeksBack * 7 * DAY_MS;
    const weekFirstDay = isoDay(monday);
    const n = (counters.get(spec.weeksBack) ?? 0) + 1;
    counters.set(spec.weeksBack, n);
    const id = `demo-fault-${weekFirstDay}-${n}`;
    const occurredAt = instant(monday, spec.day, spec.at);
    const reason = spec.reason?.[locale] ?? null;
    // A reason with no evidence is honest; the fault under review also carries one.
    const honest = reason !== null;
    const scored = scoreFault(
      { type: spec.type, reason: honest ? "honest" : "none" },
      DEFAULT_FAULT_SETTINGS,
    );
    const silent = scoreFault({ type: spec.type, reason: "none" }, DEFAULT_FAULT_SETTINGS);
    const deadline = instant(monday, 6, "23:59");
    const entry: FaultLedgerEntry = {
      id,
      type: spec.type,
      occurredAt: occurredAt.toISOString(),
      // A wake-up has the signal rules derives from its scheduled time (`routineSignal`), so a
      // late event of the same morning is this fault, not a second one.
      signalRef:
        spec.type === "wake_late" && spec.block
          ? `routine:wake_late:${instant(monday, spec.day, spec.block.expected).toISOString()}`
          : `demo-signal-${id}`,
      reasonRef: reason === null ? null : `demo-reason-${id}`,
      weightSnapshot: silent.weightSnapshot,
      // The values the fault ends with; `seedDemoFaults` opens it at zero and moves it on.
      points:
        spec.state === "pending_reason" || spec.state === "under_review"
          ? 0
          : spec.waived || !honest
            ? silent.points
            : scored.points,
      status: spec.state,
      outcome: spec.state !== "final" ? null : spec.waived ? "waived_system" : "kept",
      faultDeadline: deadline.toISOString(),
      waiver: spec.waived ? "heartbeat_gap_outage" : null,
      systemCause: spec.waived ? TEXT.outage[locale] : null,
      sessionId: null,
      block: spec.block
        ? blockFacts({
            title: spec.block.title[locale],
            expectedAt: instant(monday, spec.day, spec.block.expected).toISOString(),
            actualAt:
              spec.block.actual === null
                ? null
                : instant(monday, spec.day, spec.block.actual).toISOString(),
          })
        : null,
      weekFirstDay,
      reasonText: reason,
      evidenceKind: spec.evidence?.kind ?? null,
      evidenceCount: spec.evidence?.count ?? 0,
      honestReason: honest,
    };
    return {
      entry,
      recordedAt: new Date(occurredAt.getTime() + 30 * MINUTE_MS),
      finalAt: deadline,
    };
  });
}

/** Ids of the demo faults of the week that starts on `firstDay`, in the order of the table. */
export function demoFaultIdsOfWeek(now: Date, firstDay: string): string[] {
  return buildDemoFaults(now, "en")
    .filter((f) => f.entry.weekFirstDay === firstDay)
    .map((f) => f.entry.id);
}

/**
 * Stores the 13 faults through the same steps a real fault takes: opened at zero points, then
 * recorded, put under review and made final, each with an audit record. A fault already stored
 * (same signal) is left as it is, so a repeat changes nothing.
 */
export async function seedDemoFaults(deps: {
  store: FaultStore;
  userId: string;
  now: Date;
  locale: "vi" | "en";
}): Promise<void> {
  for (const fault of buildDemoFaults(deps.now, deps.locale)) {
    const { entry } = fault;
    const audit = (
      action: "fault.opened" | "fault.recorded" | "fault.under_review" | "fault.final",
      at: Date,
      detail: Record<string, unknown> = {},
    ) => ({
      id: `${entry.id}-${action}`,
      faultId: entry.id,
      action,
      at: at.toISOString(),
      detail,
    });
    const opened = await deps.store.insertOnce(
      deps.userId,
      { ...entry, status: "pending_reason", points: 0, outcome: null, reasonRef: null },
      audit("fault.opened", new Date(entry.occurredAt), { weightSnapshot: entry.weightSnapshot }),
    );
    if (!opened) continue;
    const hasReason = entry.reasonText !== null && entry.reasonText !== undefined;
    let status: FaultLedgerEntry["status"] = "pending_reason";
    if (hasReason) {
      await deps.store.transition(
        deps.userId,
        entry.id,
        [status],
        "recorded",
        audit("fault.recorded", fault.recordedAt, { reasonText: entry.reasonText ?? "" }),
        {
          reasonRef: entry.reasonRef,
          reasonText: entry.reasonText,
          honestReason: entry.honestReason,
          points: entry.status === "under_review" ? 0 : entry.points,
        },
      );
      status = "recorded";
    }
    if ((entry.evidenceCount ?? 0) > 0) {
      await deps.store.transition(
        deps.userId,
        entry.id,
        [status],
        "under_review",
        audit("fault.under_review", fault.recordedAt, { evidenceCount: entry.evidenceCount ?? 0 }),
        { evidenceKind: entry.evidenceKind, evidenceCount: entry.evidenceCount, points: 0 },
      );
      status = "under_review";
    }
    if (entry.status === "final") {
      await deps.store.transition(
        deps.userId,
        entry.id,
        [status],
        "final",
        audit("fault.final", fault.finalAt, { outcome: entry.outcome ?? "" }),
        {
          outcome: entry.outcome,
          points: entry.points,
          waiver: entry.waiver,
          systemCause: entry.systemCause,
        },
      );
    }
    // The seed is not an event source: no `fault.opened` or `fault.final` goes out for it.
    await deps.store.markEventPublished(deps.userId, entry.id, deps.now.toISOString());
  }
}

/** The reward settings of the canvas: the demo settings and the Entertainment category. */
export function demoRewardSettings(categoryId: string | null): RewardSettings {
  return {
    cleanStreakDays: DEMO_FAULT_SETTINGS["reward.clean_streak_days"],
    unlockAmountVnd: DEMO_FAULT_SETTINGS["reward.unlock_amount_vnd"],
    categoryId,
  };
}

/**
 * Stores what the weeks around the clean streak decided: week 02 - 08/11 was not clean, weeks
 * 09 - 15/11 and 16 - 22/11 were, and the second one reached the 14-day milestone and unlocked a
 * reward on 22/11 (Q-0034 AX, answer A). `categoryId` is where the reward goes.
 */
export async function seedDemoRewards(deps: {
  store: RewardStore;
  userId: string;
  now: Date;
  categoryId: string | null;
  faultIds: readonly string[];
}): Promise<void> {
  const settingsSnapshot = demoRewardSettings(deps.categoryId);
  const week = (weeksBack: number) => demoWeekFirstDay(deps.now, weeksBack);
  const unlockedAt = instant(localMonday(deps.now), -1, "23:59").toISOString();
  const weeks = [
    { firstDay: week(3), clean: false, unlocked: false, cleanWeeks: 0 },
    { firstDay: week(2), clean: true, unlocked: false, cleanWeeks: 1 },
    { firstDay: week(1), clean: true, unlocked: true, cleanWeeks: 0 },
  ];
  for (const w of weeks) {
    const weekId = `demo-week-${w.firstDay}`;
    await deps.store.insertOnce(deps.userId, {
      weekId,
      firstDay: w.firstDay,
      clean: w.clean,
      unlocked: w.unlocked,
      cleanWeeks: w.cleanWeeks,
      settingsSnapshot,
      faultIdsConsidered: w.clean ? [] : [...deps.faultIds],
      event: w.unlocked
        ? ({
            id: `demo-reward-unlocked-${weekId}`,
            type: "reward.unlocked",
            userId: deps.userId,
            occurredAt: unlockedAt,
            schemaVersion: 1,
            payload: {
              amountVnd: settingsSnapshot.unlockAmountVnd,
              categoryId: deps.categoryId,
            },
          } as EventEnvelope)
        : null,
      published: true,
    });
  }
}

/** The contract the user signed on the first day of the running cycle, with the demo settings. */
export async function seedDemoContract(deps: {
  contracts: ContractStore;
  cycleContracts: CycleContractStore;
  userId: string;
  cycleId: string;
  cycleFirstDay: string;
  contractId: string;
}): Promise<void> {
  // 07:30 local time on the first day of the cycle, the hour the funding of the canvas arrived.
  const signedAt = new Date(Date.parse(`${deps.cycleFirstDay}T00:30:00.000Z`));
  await deps.cycleContracts.save(deps.userId, {
    cycleId: deps.cycleId,
    firstDay: deps.cycleFirstDay,
  });
  const saved = await deps.contracts.save(deps.userId, {
    id: deps.contractId,
    cycleId: deps.cycleId,
    version: 1,
    signedAt: signedAt.toISOString(),
    summary: {
      budgetRules: {},
      supervisionWindows: [],
      thresholds: [...DEMO_FAULT_SETTINGS["fault.thresholds"]],
      weeklyCapVnd: DEMO_FAULT_SETTINGS["penalty.weekly_cap_vnd"],
      commitRoutines: [],
      penaltySavingsUnlock: {
        kind: "maturity_date",
        value: DEMO_FAULT_SETTINGS["contract.penalty_savings_unlock"].date,
      },
    },
  });
  // The seed is not an event source: `contract.signed` is not owed for it.
  if (saved) {
    await deps.contracts.markEventPublished(deps.userId, deps.contractId, signedAt.toISOString());
  }
}

/** Records how each demo penalty was taken from the `want` categories of the budget. */
export async function seedDemoPenaltyDebts(deps: {
  store: PenaltyDebtStore;
  userId: string;
  at: Date;
  penalties: readonly { penaltyId: string; categoryId: string; amountVnd: number }[];
}): Promise<void> {
  for (const p of deps.penalties) {
    await deps.store.insertOnce(deps.userId, {
      id: `demo-penalty-debt-${p.penaltyId}`,
      penaltyId: p.penaltyId,
      at: deps.at.toISOString(),
      carriedInVnd: 0,
      penaltyVnd: p.amountVnd,
      deductions: [{ categoryId: p.categoryId, amountVnd: p.amountVnd }],
      shortfallVnd: 0,
    });
  }
}

/**
 * The reward settings reader of the demo: the user's settings from identity, with the reward
 * going to the Entertainment category of the running cycle (no setting holds a category yet).
 */
export function withDemoRewardCategory(
  read: (userId: string, at: Date, cycleId?: string) => Promise<RewardSettings>,
  entertainmentId: (userId: string) => Promise<string | null>,
): (userId: string, at: Date, cycleId?: string) => Promise<RewardSettings> {
  return async (userId, at, cycleId) => ({
    ...(await read(userId, at, cycleId)),
    categoryId: await entertainmentId(userId),
  });
}
