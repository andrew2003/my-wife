import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryFaultStore, type FaultLedgerEntry, type SpecialPeriod } from "../src/fault";
import {
  DEFAULT_REWARD_SETTINGS,
  InMemoryRewardStore,
  createRewardService,
  listUnlockedRewards,
  rejudgeWeeks,
  type RewardWeekRecord,
} from "../src/reward";
import { weekWindow } from "../src/weekly-fault-penalty";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-28T00:05:00.000Z");
const LATER = new Date("2026-12-22T09:00:00.000Z");
const WEEKS = ["2026-11-23", "2026-11-30", "2026-12-07", "2026-12-14"];

/** `c` clean, `d` dirty, `n` neutral, `u` unlocked; the digit is the stored streak. */
function rows(spec: string): RewardWeekRecord[] {
  return spec.split(" ").map((token, i) => ({
    weekId: `w-${WEEKS[i]}`,
    firstDay: WEEKS[i]!,
    clean: token[0] === "c" || token[0] === "u",
    neutral: token[0] === "n",
    unlocked: token[0] === "u",
    cleanWeeks: Number(token.slice(1)),
    settingsSnapshot: DEFAULT_REWARD_SETTINGS,
    faultIdsConsidered: token[0] === "d" ? ["f"] : [],
    event: null,
    published: false,
  }));
}

const show = (records: readonly RewardWeekRecord[]) =>
  records
    .map((r) => `${r.unlocked ? "u" : r.neutral ? "n" : r.clean ? "c" : "d"}${r.cleanWeeks}`)
    .join(" ");

describe("rejudgeWeeks (table)", () => {
  it.each([
    { name: "a dirty week carries the streak", before: "c1 d0 c1", hit: [1], after: "c1 n1 c2" },
    { name: "a clean week stops counting", before: "c1 c2 c3", hit: [1], after: "c1 n1 c2" },
    { name: "the first week", before: "d0 c1", hit: [0], after: "n0 c1" },
    { name: "a later dirty week still resets", before: "c1 d0 d0", hit: [1], after: "c1 n1 d0" },
    { name: "two weeks of one period", before: "c1 d0 d0 c1", hit: [1, 2], after: "c1 n1 n1 c2" },
    { name: "an unlocked week is not changed", before: "c1 u0 c1", hit: [1], after: "c1 u0 c1" },
    {
      name: "an unlocked later week stays and the streak after it too",
      before: "c1 d0 u0 c1",
      hit: [1],
      after: "c1 n1 u0 c1",
    },
    { name: "a week already neutral", before: "c1 n1 c2", hit: [1], after: "c1 n1 c2" },
    { name: "no judged week is covered", before: "c1 d0", hit: [], after: "c1 d0" },
  ])("$name", ({ before, hit, after }) => {
    const records = rows(before);
    const changed = rejudgeWeeks({
      records,
      covered: new Set(hit.map((i) => records[i]!.weekId)),
      periodId: "p",
      sourceEventId: "evt",
      at: LATER,
    });
    const merged = records.map((r) => changed.find((c) => c.weekId === r.weekId) ?? r);
    expect(show(merged)).toBe(after);
    // A second run finds nothing left to do.
    expect(
      rejudgeWeeks({
        records: merged,
        covered: new Set(hit.map((i) => records[i]!.weekId)),
        periodId: "p",
        sourceEventId: "evt",
        at: LATER,
      }),
    ).toEqual([]);
  });

  it("does not continue a streak over a week that was never judged", () => {
    const [a, , c] = rows("d0 c1 c1");
    expect(
      rejudgeWeeks({
        records: [a!, c!],
        covered: new Set([a!.weekId]),
        periodId: "p",
        sourceEventId: "evt",
        at: LATER,
      }).map((r) => [r.weekId, r.cleanWeeks]),
    ).toEqual([[a!.weekId, 0]]);
  });

  it("keeps what a re-judged week was, for the audit trail", () => {
    const [changed] = rejudgeWeeks({
      records: rows("d0"),
      covered: new Set([`w-${WEEKS[0]}`]),
      periodId: "p",
      sourceEventId: "evt",
      at: LATER,
    });
    expect(changed).toMatchObject({
      specialPeriodIds: ["p"],
      faultIdsConsidered: ["f"],
      rejudgments: [
        {
          at: LATER.toISOString(),
          sourceEventId: "evt",
          periodId: "p",
          before: { clean: false, neutral: false, cleanWeeks: 0 },
        },
      ],
    });
  });
});

const weekClosed = (firstDay: string): EventEnvelope =>
  ({
    id: `evt-${firstDay}`,
    type: "week.closed",
    userId: USER,
    occurredAt: NOW.toISOString(),
    schemaVersion: 1,
    payload: { weekId: `w-${firstDay}`, firstDay, weekIndexInCycle: 1 },
  }) as EventEnvelope;

const started = (from: string, to: string): EventEnvelope =>
  ({
    id: `special-${from}`,
    type: "special_mode.started",
    userId: USER,
    occurredAt: LATER.toISOString(),
    schemaVersion: 1,
    payload: {
      periodId: "99999999-9999-4999-8999-999999999999",
      kind: "sick",
      from,
      to,
      retroactive: true,
    },
  }) as EventEnvelope;

const fault = (occurredAt: string): FaultLedgerEntry =>
  ({
    id: `f-${occurredAt}`,
    type: "no_face",
    occurredAt,
    signalRef: `sig-${occurredAt}`,
    reasonRef: null,
    weightSnapshot: 2,
    points: 2,
    status: "final",
    outcome: "kept",
    faultDeadline: "2026-12-30T00:00:00.000Z",
    waiver: null,
    systemCause: null,
    honestReason: false,
  }) as FaultLedgerEntry;

function setup(cleanStreakDays: number, faultDays: string[] = []) {
  const faultStore = new InMemoryFaultStore();
  for (const day of faultDays) {
    const f = fault(`${day}T10:00:00.000Z`);
    faultStore.insertOnce(USER, f, { id: `a-${f.id}` } as never);
  }
  const rewardStore = new InMemoryRewardStore();
  const published: EventEnvelope[] = [];
  const readRewardSettings = async () => ({ ...DEFAULT_REWARD_SETTINGS, cleanStreakDays });
  let clock = LATER;
  const app = createApp(config, {
    faultStore,
    rewardStore,
    readRewardSettings,
    publish: (e) => void published.push(e),
    now: () => clock,
  });
  const post = async (url: string, payload: object) =>
    (await app.inject({ method: "POST", url, payload })).json();
  const close = async (...days: string[]) => {
    // A close is applied only once its week has ended; everything else happens at LATER.
    for (const d of days) {
      clock = new Date(Math.max(LATER.getTime(), weekWindow(d).to.getTime()));
      await post("/events/week-closed-reward", weekClosed(d));
    }
    clock = LATER;
  };
  const rewards = async () =>
    (await app.inject({ method: "GET", url: "/rewards", headers: { "x-user-id": USER } })).json()
      .data;
  return { faultStore, rewardStore, published, post, close, rewards };
}

describe("special_mode.started after a week was judged", () => {
  const sick = started("2026-12-16T00:00:00.000Z", "2026-12-17T00:00:00.000Z");

  it("treats the judged week as neutral for the streak", async () => {
    const t = setup(28, ["2026-12-15"]);
    await t.close("2026-12-07", "2026-12-14");
    expect((await t.rewards()).wholeWeeks).toBe(0);
    await t.post("/events/special-mode", sick);
    expect(t.rewardStore.find(USER, "w-2026-12-14")).toMatchObject({
      clean: false,
      neutral: true,
      cleanWeeks: 1,
    });
    expect((await t.rewards()).wholeWeeks).toBe(1);
    // The next week continues the streak, and a redelivery changes nothing.
    await t.close("2026-12-21");
    await t.post("/events/special-mode", sick);
    expect(t.rewardStore.find(USER, "w-2026-12-21")).toMatchObject({ cleanWeeks: 2 });
    expect(t.rewardStore.find(USER, "w-2026-12-14")?.rejudgments).toHaveLength(1);
  });

  it("does not take back or change an unlocked reward", async () => {
    const t = setup(14);
    await t.close("2026-12-07", "2026-12-14");
    const before = await t.rewards();
    const record = t.rewardStore.find(USER, "w-2026-12-14");
    await t.post(
      "/events/special-mode",
      started("2026-12-09T00:00:00.000Z", "2026-12-17T00:00:00.000Z"),
    );
    expect(t.rewardStore.find(USER, "w-2026-12-07")).toMatchObject({ neutral: true });
    expect(t.rewardStore.find(USER, "w-2026-12-14")).toMatchObject({
      unlocked: true,
      cleanWeeks: 0,
      event: record?.event,
    });
    expect((await t.rewards()).unlocked).toEqual(before.unlocked);
    expect(t.published.filter((e) => e.type === "reward.unlocked")).toHaveLength(1);
  });

  it("unlocks nothing for a past week; the next clean week does", async () => {
    const t = setup(21, ["2026-12-01"]);
    await t.close("2026-11-23", "2026-11-30", "2026-12-07", "2026-12-14");
    await t.post(
      "/events/special-mode",
      started("2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z"),
    );
    expect(t.published.filter((e) => e.type === "reward.unlocked")).toHaveLength(0);
    expect((await t.rewards()).wholeWeeks).toBe(3);
    await t.close("2026-12-21");
    expect(t.published.filter((e) => e.type === "reward.unlocked")).toHaveLength(1);
    expect(listUnlockedRewards(t.rewardStore.list(USER))[0]).toMatchObject({ streakDays: 28 });
  });

  it("uses the user's week boundaries", async () => {
    const faultStore = new InMemoryFaultStore();
    const store = new InMemoryRewardStore();
    const svc = createRewardService({
      faultStore,
      store,
      readTimeZone: async () => "Asia/Ho_Chi_Minh",
      // Long enough that neither week unlocks, so both can be re-judged.
      readSettings: async () => ({ ...DEFAULT_REWARD_SETTINGS, cleanStreakDays: 28 }),
    });
    await svc.onWeekClosed(weekClosed("2026-12-07"), NOW);
    await svc.onWeekClosed(weekClosed("2026-12-14"), NOW);
    // 17:00 UTC on Sunday is already Monday 14 December in Vietnam.
    const period: SpecialPeriod = {
      id: "p",
      from: "2026-12-13T17:00:00.000Z",
      to: "2026-12-14T17:00:00.000Z",
    };
    await svc.onSpecialPeriod(USER, period, "evt", LATER);
    expect(store.find(USER, "w-2026-12-07")).toMatchObject({ neutral: false });
    expect(store.find(USER, "w-2026-12-14")).toMatchObject({ neutral: true });
  });

  it("sees a week that is being judged while the period arrives", async () => {
    const faultStore = new InMemoryFaultStore();
    const store = new InMemoryRewardStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const list = faultStore.listSpecialPeriods.bind(faultStore);
    // The judgement reads the periods before the new one is saved, then is held.
    const svc = createRewardService({
      faultStore: {
        list: (u) => faultStore.list(u),
        listSpecialPeriods: async (u) => {
          const read = [...(await list(u))];
          await gate;
          return read;
        },
      },
      store,
      readSettings: async () => ({ ...DEFAULT_REWARD_SETTINGS, cleanStreakDays: 28 }),
    });
    const judging = svc.onWeekClosed(weekClosed("2026-12-14"), NOW);
    const period: SpecialPeriod = {
      id: "p",
      from: "2026-12-15T00:00:00.000Z",
      to: "2026-12-16T00:00:00.000Z",
    };
    await new Promise((r) => setImmediate(r));
    faultStore.saveSpecialPeriod(USER, period);
    const rejudging = svc.onSpecialPeriod(USER, period, "evt", LATER);
    release();
    await Promise.all([judging, rejudging]);
    expect(store.find(USER, "w-2026-12-14")).toMatchObject({ neutral: true });
  });
});
