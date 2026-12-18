/**
 * An unknown purchase of a week that already closed, booked while its cycle is still running
 * (MW-418, spec 10 sections 7 and 8): the overspend of that week is recomputed, so the limit
 * deduction reaches the next week and `overspend.detected` is published.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { buildHistory } from "../src/history";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";

const START = new Date("2026-03-02T03:00:00Z");
const WEEK_ONE_CLOSED = new Date("2026-03-10T03:00:00Z");
const PURCHASE = "2026-03-04T05:00:00Z";
const PAST_DEADLINE = new Date("2026-03-14T06:00:00Z");

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

const event = (type: string, id: string, payload: unknown) =>
  ({
    id,
    type,
    occurredAt: START.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

async function setup() {
  let n = 0;
  const newId = () => `id-${++n}`;
  const published: EventEnvelope[] = [];
  const facts = new Map<string, unknown>();
  const clock = { at: START };
  const store = new MemorySampleBudgetStore();
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => START,
    newId,
    publish: () => undefined,
  })(event("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }));
  const app = await createApp(config, {
    store,
    now: () => clock.at,
    publish: async (e: EventEnvelope) => {
      published.push(e);
    },
    readSettings: async () => ({}),
    readReceipt: async (_userId: string, receiptId: string) => facts.get(receiptId) as never,
  });
  const r = (await store.find("u1"))!;
  r.cycle.state = "running";
  r.cycle.firstDay = "2026-03-02";
  r.cycle.weeks = 4;
  r.cycle.openedAt = START.toISOString();
  r.plan = undefined;
  for (const c of r.categories) {
    if (c.priority === "want") c.priority = "need";
  }
  const food = r.categories.find((c) => c.shortCode === "AN")!;
  Object.assign(food, { cycleLimitVnd: 4_000_000, priority: "want", wantOrder: 0 });
  return { r, app, published, facts, clock, food };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function lateMail(s: Setup, amountVnd: number) {
  s.clock.at = WEEK_ONE_CLOSED;
  await s.app.onWeekClosed(
    event("week.closed", "w1", { weekId: "w1", firstDay: "2026-03-02", weekIndexInCycle: 1 }),
  );
  expect(s.r.closedWeeks).toHaveLength(1);
  s.facts.set("r-late", {
    bankTransactionRef: "late",
    bankAccountHint: "MAIN",
    direction: "out",
    amountVnd,
    occurredAt: PURCHASE,
    memo: "coffee",
    counterparty: null,
  });
  await s.app.onReceiptUnknown(
    event("receipt.unknown", "ev-late", {
      receiptId: "r-late",
      templateFingerprint: "f",
      sender: "bank",
    }),
  );
  expect(s.r.anomalies).toMatchObject([{ state: "open" }]);
}

const ofType = (s: Setup, type: string) => s.published.filter((e) => e.type === type);

describe("an unknown purchase of a closed week, the cycle still running", () => {
  const cases = [
    { amountVnd: 300_000, excessVnd: 0 },
    { amountVnd: 1_000_000, excessVnd: 0 },
    { amountVnd: 1_200_000, excessVnd: 200_000 },
    { amountVnd: 2_000_000, excessVnd: 1_000_000 },
  ];
  const all = cases.flatMap((c) => (["answer", "deadline"] as const).map((by) => ({ ...c, by })));

  it.each(all)("$amountVnd booked by $by gives excess $excessVnd", async (c) => {
    const s = await setup();
    await lateMail(s, c.amountVnd);
    const anomaly = s.r.anomalies[0]!;
    if (c.by === "answer") {
      const res = await s.app.inject({
        method: "POST",
        url: `/budget/anomalies/${anomaly.id}/category`,
        headers: { "x-user-id": "u1" },
        payload: { categoryId: s.food.id },
      });
      expect(res.statusCode).toBe(200);
    } else {
      s.clock.at = PAST_DEADLINE;
      await s.app.runUnknownDeadlines(PAST_DEADLINE);
    }

    expect(s.r.transactions).toMatchObject([{ amountVnd: c.amountVnd, categoryId: s.food.id }]);
    expect(buildHistory(s.r, 1_000).weeks[0]).toMatchObject({
      weekIndex: 1,
      spentVnd: c.amountVnd,
      overLimitVnd: c.excessVnd,
    });
    expect(s.r.overspends.map((o) => [o.weekIndex, o.excessVnd])).toEqual(
      c.excessVnd ? [[1, c.excessVnd]] : [],
    );
    expect(s.r.limitAdjustments.length > 0).toBe(c.excessVnd > 0);
    expect(ofType(s, "overspend.detected").map((e) => e.payload)).toEqual(
      c.excessVnd ? [expect.objectContaining({ weekIndex: 1, excessVnd: c.excessVnd })] : [],
    );
    expect(ofType(s, "anomaly.resolved")).toHaveLength(1);
    expect(s.r.audit.filter((a) => a.action === "overspend_recomputed")).toHaveLength(
      c.excessVnd ? 1 : 0,
    );
  });
});
