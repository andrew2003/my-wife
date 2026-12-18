import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { RewardsResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryFaultStore, type FaultLedgerEntry } from "../src/fault";
import {
  DEFAULT_REWARD_SETTINGS,
  InMemoryRewardStore,
  type RewardSettings,
  type RewardWeekRecord,
} from "../src/reward";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";
const SETTINGS: RewardSettings = { ...DEFAULT_REWARD_SETTINGS, cleanStreakDays: 28 };

function week(firstDay: string, over: Partial<RewardWeekRecord> = {}): RewardWeekRecord {
  return {
    weekId: `w-${firstDay}`,
    firstDay,
    clean: true,
    unlocked: false,
    cleanWeeks: 1,
    settingsSnapshot: SETTINGS,
    faultIdsConsidered: [],
    event: null,
    published: true,
    ...over,
  };
}

function fault(at: string, n = 1): FaultLedgerEntry {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    type: "camera_off",
    occurredAt: at,
    signalRef: `sig-${n}`,
    reasonRef: null,
    weightSnapshot: 2,
    points: 2,
    status: "recorded",
    outcome: null,
    faultDeadline: "2026-12-30T00:00:00.000Z",
    waiver: null,
    systemCause: null,
    honestReason: false,
  } as FaultLedgerEntry;
}

async function call(opts: {
  now: string;
  weeks?: RewardWeekRecord[];
  faults?: FaultLedgerEntry[];
  user?: string | null;
}) {
  const faultStore = new InMemoryFaultStore();
  for (const f of opts.faults ?? []) faultStore.insertOnce(USER, f, { id: `a-${f.id}` } as never);
  const rewardStore = new InMemoryRewardStore();
  for (const w of opts.weeks ?? []) rewardStore.insertOnce(USER, w);
  rewardStore.insertOnce(OTHER, week("2026-12-07", { weekId: "other" }));
  const app = createApp(config, {
    faultStore,
    rewardStore,
    readRewardSettings: async () => SETTINGS,
    now: () => new Date(opts.now),
  });
  const user = opts.user === undefined ? USER : opts.user;
  return app.inject({
    method: "GET",
    url: "/rewards",
    headers: user ? { "x-user-id": user } : {},
  });
}

// The running UTC week starts on Monday 2026-12-14.
const TWO_WEEKS = [
  week("2026-11-30", { cleanWeeks: 1 }),
  week("2026-12-07", { cleanWeeks: 2 }),
];

describe("GET /rewards streak", () => {
  const cases = [
    {
      name: "2 clean weeks and 3 clean days read 17 days; bonus counts 2 whole weeks",
      now: "2026-12-17T10:00:00.000Z",
      weeks: TWO_WEEKS,
      faults: [],
      streakDays: 17,
      wholeWeeks: 2,
      days: 3,
    },
    {
      name: "first instant of the week: no running days yet",
      now: "2026-12-14T00:00:00.000Z",
      weeks: TWO_WEEKS,
      faults: [],
      streakDays: 14,
      wholeWeeks: 2,
      days: 0,
    },
    {
      name: "a skipped week breaks the whole weeks",
      now: "2026-12-17T10:00:00.000Z",
      weeks: [week("2026-11-30", { cleanWeeks: 1 })],
      faults: [],
      streakDays: 3,
      wholeWeeks: 0,
      days: 3,
    },
    {
      name: "a dirty previous week gives no whole weeks",
      now: "2026-12-17T10:00:00.000Z",
      weeks: [week("2026-12-07", { clean: false, cleanWeeks: 0 })],
      faults: [],
      streakDays: 3,
      wholeWeeks: 0,
      days: 3,
    },
    {
      name: "a fault on Tuesday resets: only the full days after it count",
      now: "2026-12-17T10:00:00.000Z",
      weeks: TWO_WEEKS,
      faults: [fault("2026-12-15T09:00:00.000Z")],
      streakDays: 1,
      wholeWeeks: 0,
      days: 1,
    },
    {
      name: "a fault today leaves zero days",
      now: "2026-12-17T10:00:00.000Z",
      weeks: TWO_WEEKS,
      faults: [fault("2026-12-17T08:00:00.000Z")],
      streakDays: 0,
      wholeWeeks: 0,
      days: 0,
    },
    {
      name: "no stored weeks",
      now: "2026-12-17T10:00:00.000Z",
      weeks: [],
      faults: [],
      streakDays: 3,
      wholeWeeks: 0,
      days: 3,
    },
  ];
  it.each(cases)("$name", async (c) => {
    const res = await call(c);
    expect(res.statusCode).toBe(200);
    const body = RewardsResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data).toMatchObject({
      streakDays: c.streakDays,
      wholeWeeks: c.wholeWeeks,
      runningWeekCleanDays: c.days,
      runningWeekFirstDay: "2026-12-14",
      nextUnlockDays: 28,
      amountVnd: SETTINGS.unlockAmountVnd,
      categoryId: null,
    });
  });

  it("requires the forwarded user id", async () => {
    expect((await call({ now: "2026-12-17T10:00:00.000Z", user: null })).statusCode).toBe(401);
  });
});

describe("GET /rewards unlocked list", () => {
  it("lists each unlocked reward with date, streak days and amount, newest first, own user only", async () => {
    const unlockEvent = (weekId: string, at: string, amountVnd: number) =>
      ({
        id: `reward-unlocked-${weekId}`,
        type: "reward.unlocked",
        userId: USER,
        occurredAt: at,
        schemaVersion: 1,
        payload: { amountVnd, categoryId: null },
      }) as never;
    const weeks = [
      week("2026-10-26", { cleanWeeks: 1 }),
      week("2026-11-02", { cleanWeeks: 2 }),
      week("2026-11-09", { cleanWeeks: 3 }),
      week("2026-11-16", {
        cleanWeeks: 0,
        unlocked: true,
        event: unlockEvent("w-2026-11-16", "2026-11-23T00:05:00.000Z", 200000),
      }),
      week("2026-11-23", { clean: false, cleanWeeks: 0 }),
      week("2026-11-30", {
        cleanWeeks: 0,
        unlocked: true,
        settingsSnapshot: { ...SETTINGS, cleanStreakDays: 7 },
        event: unlockEvent("w-2026-11-30", "2026-12-07T00:05:00.000Z", 50000),
      }),
    ];
    const res = await call({ now: "2026-12-17T10:00:00.000Z", weeks });
    const body = RewardsResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.unlocked).toEqual([
      {
        weekId: "w-2026-11-30",
        unlockedAt: "2026-12-07T00:05:00.000Z",
        streakDays: 7,
        amountVnd: 50000,
        categoryId: null,
      },
      {
        weekId: "w-2026-11-16",
        unlockedAt: "2026-11-23T00:05:00.000Z",
        streakDays: 28,
        amountVnd: 200000,
        categoryId: null,
      },
    ]);
  });

  it("is an empty list when nothing unlocked", async () => {
    const res = await call({ now: "2026-12-17T10:00:00.000Z" });
    const body = RewardsResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.unlocked).toEqual([]);
  });
});
