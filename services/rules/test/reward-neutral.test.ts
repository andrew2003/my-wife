import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { RewardsResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryFaultStore, type FaultLedgerEntry, type SpecialPeriod } from "../src/fault";
import {
  DEFAULT_REWARD_SETTINGS,
  InMemoryRewardStore,
  createRewardService,
  evaluateReward,
  listUnlockedRewards,
  type RewardSettings,
} from "../src/reward";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-28T00:05:00.000Z");
const SETTINGS: RewardSettings = { ...DEFAULT_REWARD_SETTINGS, cleanStreakDays: 14 };
/** Three UTC weeks in a row; the tests put the special period around the middle one. */
const WEEKS = ["2026-11-30", "2026-12-07", "2026-12-14"];

const weekClosed = (firstDay: string): EventEnvelope =>
  ({
    id: `evt-${firstDay}`,
    type: "week.closed",
    userId: USER,
    occurredAt: NOW.toISOString(),
    schemaVersion: 1,
    payload: { weekId: `w-${firstDay}`, firstDay, weekIndexInCycle: 1 },
  }) as EventEnvelope;

const fault = (occurredAt: string, status: "final" | "recorded" = "final"): FaultLedgerEntry =>
  ({
    id: `f-${occurredAt}`,
    type: "no_face",
    occurredAt,
    signalRef: `sig-${occurredAt}`,
    reasonRef: null,
    weightSnapshot: 2,
    points: 2,
    status,
    outcome: status === "final" ? "kept" : null,
    faultDeadline: "2026-12-30T00:00:00.000Z",
    waiver: null,
    systemCause: null,
    honestReason: false,
  }) as FaultLedgerEntry;

const period = (from: string, to: string): SpecialPeriod => ({ id: `p-${from}`, from, to });

function setup(periods: SpecialPeriod[], faults: FaultLedgerEntry[] = [], owner = USER) {
  const faultStore = new InMemoryFaultStore();
  for (const p of periods) faultStore.saveSpecialPeriod(owner, p);
  for (const f of faults) faultStore.insertOnce(USER, f, { id: `a-${f.id}` } as never);
  const store = new InMemoryRewardStore();
  const published: EventEnvelope[] = [];
  const svc = createRewardService({
    faultStore,
    store,
    readSettings: async () => SETTINGS,
    publish: (e) => void published.push(e),
  });
  const close = async (days: readonly string[] = WEEKS) => {
    for (const d of days) await svc.onWeekClosed(weekClosed(d), NOW);
  };
  return { svc, store, faultStore, published, close };
}

describe("evaluateReward with a neutral week (table)", () => {
  it.each([
    { name: "keeps an empty streak", clean: true, neutral: true, prior: 0, next: 0 },
    { name: "keeps a running streak", clean: true, neutral: true, prior: 1, next: 1 },
    { name: "is not broken by points", clean: false, neutral: true, prior: 1, next: 1 },
  ])("$name", ({ clean, neutral, prior, next }) => {
    expect(evaluateReward({ clean, neutral, priorCleanWeeks: prior, settings: SETTINGS })).toEqual({
      unlock: false,
      cleanWeeks: next,
    });
  });
});

describe("week.closed with special-mode periods", () => {
  // The middle week is [2026-12-07T00:00Z, 2026-12-14T00:00Z).
  it.each([
    ["a day inside the week", "2026-12-09T00:00:00.000Z", "2026-12-10T00:00:00.000Z", true],
    ["the whole week", "2026-12-07T00:00:00.000Z", "2026-12-14T00:00:00.000Z", true],
    ["its first day only", "2026-12-07T00:00:00.000Z", "2026-12-08T00:00:00.000Z", true],
    ["its last day only", "2026-12-13T00:00:00.000Z", "2026-12-14T00:00:00.000Z", true],
  ])("a period covering %s makes the week neutral", async (_name, from, to) => {
    const t = setup([period(from, to)]);
    await t.close(WEEKS.slice(0, 2));
    expect(t.store.find(USER, "w-2026-12-07")).toMatchObject({
      neutral: true,
      clean: false,
      unlocked: false,
      cleanWeeks: 1,
      specialPeriodIds: [`p-${from}`],
    });
    expect(t.published).toEqual([]);
    // The clean weeks around it are consecutive for the streak.
    await t.close(WEEKS.slice(2));
    expect(t.published.map((e) => e.id)).toEqual(["reward-unlocked-w-2026-12-14"]);
  });

  it.each([
    ["ends when the week starts", "2026-12-06T00:00:00.000Z", "2026-12-07T00:00:00.000Z"],
    ["starts when the week ends", "2026-12-14T00:00:00.000Z", "2026-12-15T00:00:00.000Z"],
  ])("a period that %s does not touch the middle week", async (_name, from, to) => {
    const t = setup([period(from, to)]);
    await t.svc.onWeekClosed(weekClosed("2026-12-07"), NOW);
    expect(t.store.find(USER, "w-2026-12-07")).toMatchObject({ clean: true, neutral: false });
  });

  it("another user's period changes nothing", async () => {
    const t = setup([period("2026-12-09T00:00:00.000Z", "2026-12-10T00:00:00.000Z")], [], OTHER);
    await t.close(WEEKS.slice(0, 2));
    expect(t.published).toHaveLength(1);
  });

  it("a neutral week with a fault outside the period does not break the streak", async () => {
    const t = setup(
      [period("2026-12-09T00:00:00.000Z", "2026-12-10T00:00:00.000Z")],
      [fault("2026-12-07T10:00:00.000Z")],
    );
    await t.close();
    expect(t.published.map((e) => e.id)).toEqual(["reward-unlocked-w-2026-12-14"]);
  });

  it("a neutral week does not revive a streak broken before it", async () => {
    const t = setup(
      [period("2026-12-09T00:00:00.000Z", "2026-12-10T00:00:00.000Z")],
      [fault("2026-12-01T10:00:00.000Z")],
    );
    await t.close();
    expect(t.published).toEqual([]);
  });

  it("several neutral weeks in a row carry the streak", async () => {
    const t = setup([period("2026-12-07T00:00:00.000Z", "2026-12-21T00:00:00.000Z")]);
    await t.close([...WEEKS, "2026-12-21"]);
    expect(t.published.map((e) => e.id)).toEqual(["reward-unlocked-w-2026-12-21"]);
  });

  it("the week overlaps in the user's time zone", async () => {
    const faultStore = new InMemoryFaultStore();
    // Sunday 6 December 17:00Z is already Monday the 7th in Ho Chi Minh City.
    faultStore.saveSpecialPeriod(
      USER,
      period("2026-12-06T17:00:00.000Z", "2026-12-07T17:00:00.000Z"),
    );
    const store = new InMemoryRewardStore();
    const svc = createRewardService({
      faultStore,
      store,
      readTimeZone: async () => "Asia/Ho_Chi_Minh",
    });
    await svc.onWeekClosed(weekClosed("2026-11-30"), NOW);
    await svc.onWeekClosed(weekClosed("2026-12-07"), NOW);
    expect(store.find(USER, "w-2026-11-30")).toMatchObject({ neutral: false, clean: true });
    expect(store.find(USER, "w-2026-12-07")).toMatchObject({ neutral: true });
  });

  it("the unlocked list counts only the clean weeks of a streak with a neutral week", async () => {
    const t = setup([period("2026-12-09T00:00:00.000Z", "2026-12-10T00:00:00.000Z")]);
    await t.close();
    expect(listUnlockedRewards(t.store.list(USER)).map((i) => i.streakDays)).toEqual([14]);
  });
});

describe("streak shown around special-mode weeks", () => {
  async function app(periods: SpecialPeriod[], faults: FaultLedgerEntry[] = []) {
    const t = setup(periods, faults);
    await t.close(WEEKS.slice(0, 2));
    // The running week starts on Monday 2026-12-14.
    return createApp(config, {
      faultStore: t.faultStore,
      rewardStore: t.store,
      readRewardSettings: async () => SETTINGS,
      now: () => new Date("2026-12-17T10:00:00.000Z"),
    });
  }
  const get = async (a: Awaited<ReturnType<typeof app>>, url: string) =>
    (await a.inject({ method: "GET", url, headers: { "x-user-id": USER } })).json();

  const sickLastWeek = period("2026-12-09T00:00:00.000Z", "2026-12-10T00:00:00.000Z");
  const sickThisWeek = period("2026-12-15T00:00:00.000Z", "2026-12-16T00:00:00.000Z");

  it.each([
    {
      name: "a neutral previous week keeps the whole weeks",
      periods: [sickLastWeek],
      faults: [],
      expected: { wholeWeeks: 1, runningWeekCleanDays: 3, streakDays: 10 },
    },
    {
      name: "a neutral running week adds no days and keeps the whole weeks",
      periods: [sickThisWeek],
      faults: [],
      // Both earlier weeks are clean, so the 14-day streak just unlocked and starts again.
      expected: { wholeWeeks: 0, runningWeekCleanDays: 0, streakDays: 0 },
    },
    {
      name: "a fault in a neutral running week does not drop the whole weeks",
      periods: [sickLastWeek, sickThisWeek],
      faults: [fault("2026-12-14T10:00:00.000Z", "recorded")],
      expected: { wholeWeeks: 1, runningWeekCleanDays: 0, streakDays: 7 },
    },
  ])("GET /rewards: $name", async ({ periods, faults, expected }) => {
    const body = RewardsResponseSchema.parse(await get(await app(periods, faults), "/rewards"));
    if (!body.ok) throw new Error("expected ok");
    expect(body.data).toMatchObject(expected);
  });

  it("GET /faults/summary keeps the clean-week streak after a neutral week", async () => {
    const body = await get(await app([sickLastWeek]), "/faults/summary");
    expect(body.data.cleanWeekStreak).toBe(1);
  });
});
