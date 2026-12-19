import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryContractStore } from "../src/contract";
import { InMemoryPenaltyStore } from "../src/penalty";

const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE = "22222222-2222-4222-8222-222222222221";
const CATEGORY = "55555555-5555-4555-8555-555555555555";
const NEED_CATEGORY = "55555555-5555-4555-8555-555555555556";
/** A Monday; with four cycle weeks the last week of the cycle starts on 07/12. */
const FIRST_DAY = "2026-11-16";

type Values = {
  percent: number;
  needMode: "penalize" | "warn_only";
  extra: number;
  streakDays: number;
  unlockVnd: number;
};
const SIGNED: Values = {
  percent: 50,
  needMode: "penalize",
  extra: 20,
  streakDays: 7,
  unlockVnd: 50_000,
};
const EDITED: Values = {
  percent: 10,
  needMode: "warn_only",
  extra: 0,
  streakDays: 700,
  unlockVnd: 900_000,
};

async function setup(options: { sign: boolean; budgetWeeks?: number }) {
  let clock = new Date("2026-11-16T01:00:00.000Z");
  let current = SIGNED;
  let cycleWeeks = 4;
  const events: EventEnvelope[] = [];
  const penaltyStore = new InMemoryPenaltyStore();
  const contractStore = new InMemoryContractStore();
  const app = await createApp(loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" }), {
    now: () => clock,
    contractStore,
    penaltyStore,
    publish: (e) => void events.push(e),
    readSignedCycleWeeks: async () => {
      if (options.budgetWeeks === 0) throw new Error("budget down");
      return options.budgetWeeks;
    },
    readCycleSettings: async () => ({ cycleWeeks, timeZone: "Asia/Ho_Chi_Minh" }),
    readPenaltySettings: async () => ({
      needMode: current.needMode,
      overspendPercent: current.percent,
      withdrawalExtraPercent: current.extra,
    }),
    readRewardSettings: async () => ({
      cleanStreakDays: current.streakDays,
      unlockAmountVnd: current.unlockVnd,
      categoryId: null,
    }),
  });
  const headers = { "x-user-id": USER };
  const post = async (url: string, payload: object) => {
    const res = await app.inject({ method: "POST", url, headers, payload });
    expect(res.statusCode).toBe(200);
    return res.json().data;
  };
  const event = (type: string, id: string, payload: object) =>
    ({
      id,
      type,
      userId: USER,
      occurredAt: clock.toISOString(),
      schemaVersion: 1,
      payload,
    }) as unknown as EventEnvelope;

  await post(
    "/events/cycle-opened",
    event("cycle.opened", "open", { cycleId: CYCLE, sequence: 1, firstDay: FIRST_DAY }),
  );
  if (options.sign) await post("/contracts/sign", { cycleId: CYCLE });

  return {
    app,
    headers,
    contractStore,
    async signEarlierCycle() {
      const cycleId = "22222222-2222-4222-8222-222222222229";
      const opened = { cycleId, sequence: 1, firstDay: "2026-09-21" };
      await post("/events/cycle-opened", event("cycle.opened", "earlier", opened));
      await post("/contracts/sign", { cycleId });
    },
    events,
    penaltyStore,
    /** The settings in identity change after signing, as they can once the lock is released. */
    edit(at: string, weeks = 4) {
      current = EDITED;
      cycleWeeks = weeks;
      clock = new Date(at);
    },
    overspend: (priority: "need" | "want") =>
      post(
        "/events/overspend-detected",
        event("overspend.detected", `over-${priority}`, {
          cycleId: CYCLE,
          weekIndex: 4,
          categoryId: priority === "need" ? NEED_CATEGORY : CATEGORY,
          priority,
          weeklyLimitVnd: 200_000,
          spentVnd: 300_000,
          excessVnd: 100_000,
        }),
      ),
    withdraw: (occurredAt: string) =>
      post("/events/penalty-savings-withdrawal", {
        ...event("penalty_savings.withdrawal_detected", "wd", {
          bankAccountId: "77777777-7777-4777-8777-777777777777",
          transactionId: "88888888-8888-4888-8888-888888888888",
          amountVnd: 100_000,
          detectedBy: "receipt",
        }),
        occurredAt,
      }),
    closeWeek: (firstDay: string) =>
      post(
        "/events/week-closed-reward",
        event("week.closed", `week-${firstDay}`, {
          weekId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
          firstDay,
          weekIndexInCycle: 4,
        }),
      ),
  };
}

const rows = [
  { name: "a signed cycle keeps the signed values", sign: true, use: SIGNED },
  { name: "an unsigned cycle follows the settings", sign: false, use: EDITED },
];

describe("cycle length recorded at signing", () => {
  it.each([
    { name: "that of the cycle budget holds, not the current setting", budgetWeeks: 6, weeks: 6 },
    { name: "the setting when budget does not hold the cycle", budgetWeeks: undefined, weeks: 4 },
    { name: "the setting when budget cannot be read", budgetWeeks: 0, weeks: 4 },
  ])("is $name", async ({ budgetWeeks, weeks }) => {
    const t = await setup({ sign: true, budgetWeeks });
    expect(t.contractStore.findTerms(USER, CYCLE)).toMatchObject({ cycleWeeks: weeks });
  });
});

describe("computations that run after the settings were edited", () => {
  it.each(rows)("overspend penalty: $name", async ({ sign, use }) => {
    const t = await setup({ sign });
    t.edit("2026-12-15T00:00:00.000Z", 1);
    await t.overspend("want");
    await t.overspend("need");
    const amounts = t.penaltyStore.list(USER).map((e) => e.amountVnd);
    // The need category is penalised only in `penalize` mode.
    expect(amounts).toEqual(
      use.needMode === "penalize" ? [use.percent * 1000, use.percent * 1000] : [use.percent * 1000],
    );
  });

  it.each(rows)("reward of the last week: $name", async ({ sign, use }) => {
    const t = await setup({ sign });
    t.edit("2026-12-15T00:00:00.000Z", 1);
    const result = await t.closeWeek("2026-12-07");
    expect(result.unlocked).toBe(use === SIGNED);
    expect(t.events.filter((e) => e.type === "reward.unlocked").map((e) => e.payload)).toEqual(
      use === SIGNED ? [{ amountVnd: 50_000, categoryId: null }] : [],
    );
  });

  it("a week after the signed cycle follows the settings", async () => {
    const t = await setup({ sign: true });
    t.edit("2026-12-22T00:00:00.000Z");
    expect((await t.closeWeek("2026-12-14")).unlocked).toBe(false);
  });

  it.each([
    { name: "of the signed cycle, reported late", sign: true, at: "2026-12-01", totalVnd: 120_000 },
    { name: "of an unsigned cycle", sign: false, at: "2026-12-01", totalVnd: 100_000 },
    { name: "made after the signed cycle", sign: true, at: "2026-12-15", totalVnd: 100_000 },
  ])("withdrawal $name", async ({ sign, at, totalVnd }) => {
    const t = await setup({ sign });
    // Without a signed contract a withdrawal is not penalised at all, so sign a later cycle.
    if (!sign) await t.signEarlierCycle();
    t.edit("2026-12-20T00:00:00.000Z");
    await t.withdraw(`${at}T03:00:00.000Z`);
    expect(t.penaltyStore.list(USER).map((e) => e.amountVnd)).toEqual([totalVnd]);
  });

  it("shows the signed reward for the running week", async () => {
    const t = await setup({ sign: true });
    t.edit("2026-11-25T00:00:00.000Z");
    const res = await t.app.inject({ method: "GET", url: "/rewards", headers: t.headers });
    expect(res.json().data).toMatchObject({ nextUnlockDays: 7, amountVnd: 50_000 });
  });
});
