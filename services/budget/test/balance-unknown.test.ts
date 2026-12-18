/**
 * The weekly balance check and unknown purchases (MW-449, #1065): the bank mail explains the
 * money, so an open question is no unexplained gap, and once booked it counts once.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import type { UnknownReceipt } from "../src/unknown-spend";

const OPENED = new Date("2026-03-02T03:00:00Z");
const T0 = "2026-03-02T04:00:00.000Z";
const SPENT_AT = "2026-03-04T05:00:00.000Z";
const T1 = "2026-03-08T00:00:00.000Z";
const T2 = "2026-03-09T00:00:00.000Z";
const PAST_DEADLINE = new Date("2026-03-09T01:00:00Z");
const START_VND = 5_000_000;
const AMOUNT_VND = 200_000;

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

const event = (type: string, id: string, payload: unknown) =>
  ({
    id,
    type,
    occurredAt: OPENED.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

async function setup() {
  let n = 0;
  const newId = () => `id-${++n}`;
  const published: EventEnvelope[] = [];
  const facts = new Map<string, UnknownReceipt>();
  const rejected = new Set<string>();
  const ingest: { down: boolean; meanwhile?: () => Promise<void> } = { down: false };
  const clock = { at: OPENED };
  const store = new MemorySampleBudgetStore();
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => OPENED,
    newId,
    publish: () => undefined,
  })(event("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }));
  const app = createApp(config, {
    store,
    now: () => clock.at,
    publish: (e: EventEnvelope) => void published.push(e),
    readReceipt: async (_userId: string, receiptId: string) => facts.get(receiptId),
    isReceiptRejected: async (_userId: string, receiptId: string) => {
      if (ingest.down) throw new Error("ingest down");
      // Runs once, while the first caller still waits for ingest.
      const meanwhile = ingest.meanwhile;
      delete ingest.meanwhile;
      await meanwhile?.();
      return rejected.has(receiptId);
    },
  });
  const record = () => store.get("u1")!;
  record().cycle.state = "running";
  record().cycle.firstDay = "2026-03-02";
  record().cycle.weeks = 4;
  record().cycle.openedAt = OPENED.toISOString();
  record().openedAnnounced = true;
  const account = record().accounts.find((a) => a.kind === "spending")!;
  const other = record().accounts.find((a) => a.id !== account.id)!;
  const food = record().categories.find((c) => c.shortCode === "AN")!;

  const arrive = async (receiptId: string, o: Partial<UnknownReceipt> = {}) => {
    facts.set(receiptId, {
      bankTransactionRef: receiptId,
      bankAccountHint: account.code,
      direction: "out",
      amountVnd: AMOUNT_VND,
      occurredAt: SPENT_AT,
      memo: "coffee",
      counterparty: null,
      ...o,
    });
    await app.onReceiptUnknown(
      event("receipt.unknown", `ev-${receiptId}`, { receiptId, templateFingerprint: "fp" }),
    );
  };
  const answer = async () => {
    const res = await app.inject({
      method: "POST",
      url: `/budget/anomalies/${record().anomalies[0]!.id}/category`,
      headers: { "x-user-id": "u1" },
      payload: { categoryId: food.id },
    });
    expect(res.statusCode).toBe(200);
  };
  const deadline = async () => {
    clock.at = PAST_DEADLINE;
    await app.runUnknownDeadlines(PAST_DEADLINE);
  };
  const snapshot = (balanceVnd: number, takenAt: string) =>
    app.inject({
      method: "POST",
      url: "/budget/balance-snapshots",
      headers: { "x-user-id": "u1" },
      payload: { bankAccountId: account.id, balanceVnd, takenAt },
    });
  const gaps = () =>
    published
      .filter((e) => e.type === "balance.discrepancy_found")
      .map((e) => (e.payload as { differenceVnd: number }).differenceVnd);
  /** The differences reported between a snapshot at T0 and one at T1 that moved by `delta`. */
  const check = async (delta: number) => {
    await snapshot(START_VND, T0);
    expect((await snapshot(START_VND + delta, T1)).statusCode).toBe(200);
    return gaps();
  };
  return {
    app,
    record,
    account,
    other,
    food,
    facts,
    rejected,
    ingest,
    arrive,
    answer,
    deadline,
    snapshot,
    gaps,
    check,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const book: Record<"open" | "answer" | "deadline", (s: Setup) => Promise<void>> = {
  open: async () => undefined,
  answer: (s) => s.answer(),
  deadline: (s) => s.deadline(),
};

describe("balance check and an unknown purchase", () => {
  it.each(["open", "answer", "deadline"] as const)(
    "raises no discrepancy and counts the money once (%s)",
    async (path) => {
      const s = await setup();
      await s.arrive("r1");
      expect(s.record().anomalies).toHaveLength(1);
      await book[path](s);
      expect(s.record().transactions).toHaveLength(path === "open" ? 0 : 1);
      expect(await s.check(-AMOUNT_VND)).toEqual([]);
      await s.app.close();
    },
  );

  it.each(["answer", "deadline"] as const)(
    "does not count it again in the next period once booked by %s",
    async (path) => {
      const s = await setup();
      await s.arrive("r1");
      expect(await s.check(-AMOUNT_VND)).toEqual([]);
      await book[path](s);
      await s.snapshot(START_VND - AMOUNT_VND, T2);
      expect(s.gaps()).toEqual([]);
      await s.app.close();
    },
  );

  it.each(["answer", "deadline"] as const)(
    "counts it once when the %s books it while the check waits for ingest",
    async (path) => {
      const s = await setup();
      await s.arrive("r1");
      await s.snapshot(START_VND, T0);
      s.ingest.meanwhile = () => book[path](s);
      await s.snapshot(START_VND - AMOUNT_VND, T1);
      expect(s.record().transactions).toHaveLength(1);
      expect(s.gaps()).toEqual([]);
      await s.app.close();
    },
  );

  it("counts it once when its funding arrives while the check waits for ingest", async () => {
    const s = await setup();
    await s.arrive("r1");
    await s.snapshot(START_VND, T0);
    s.ingest.meanwhile = async () => {
      s.record().fundings.push({
        bankAccountId: s.other.id,
        bankTransactionRef: "funding",
        amountVnd: AMOUNT_VND,
        occurredAt: SPENT_AT,
        sourceLegRef: "r1",
        sourceLeg: { bankAccountId: s.account.id, occurredAt: SPENT_AT },
      } as never);
    };
    await s.snapshot(START_VND - AMOUNT_VND, T1);
    expect(s.gaps()).toEqual([]);
    await s.app.close();
  });

  it("opens one question and counts the bank reference once however many receipts ask", async () => {
    const s = await setup();
    await s.arrive("r1", { bankTransactionRef: "same" });
    await s.arrive("r2", { bankTransactionRef: "same" });
    expect(s.record().anomalies).toHaveLength(1);
    expect(await s.check(-AMOUNT_VND)).toEqual([]);
    await s.app.close();
  });

  it("counts it once when the same reference is a funding's sending leg", async () => {
    const s = await setup();
    await s.arrive("r1");
    s.record().fundings.push({
      bankAccountId: s.other.id,
      bankTransactionRef: "funding",
      amountVnd: AMOUNT_VND,
      occurredAt: SPENT_AT,
      sourceLegRef: "r1",
      sourceLeg: { bankAccountId: s.account.id, occurredAt: SPENT_AT },
    } as never);
    expect(await s.check(-AMOUNT_VND)).toEqual([]);
    await s.app.close();
  });

  it.each(["cycle_not_running", "earlier_cycle"] as const)(
    "keeps counting one closed without booking (%s)",
    async (reason) => {
      const s = await setup();
      await s.arrive("r1");
      Object.assign(s.record().anomalies[0]!, { state: "resolved", closedReason: reason });
      expect(await s.check(-AMOUNT_VND)).toEqual([]);
      await s.app.close();
    },
  );

  it.each(["running", "closed"] as const)(
    "counts a late one of an ended cycle while its question is open (%s)",
    async (state) => {
      const s = await setup();
      await s.arrive("r1");
      Object.assign(s.record().anomalies[0]!, { lateBooking: true, cycleId: "ended" });
      s.record().cycle.state = state;
      expect(await s.check(-AMOUNT_VND)).toEqual([]);
      await s.app.close();
    },
  );

  it.each<{ name: string; spend: Partial<UnknownReceipt>; delta: number; reported: number[] }>([
    {
      name: "money missing beyond the purchase",
      spend: {},
      delta: -AMOUNT_VND - 50_000,
      reported: [-50_000],
    },
    {
      name: "a purchase the balance does not show",
      spend: {},
      delta: 0,
      reported: [AMOUNT_VND],
    },
    {
      name: "a purchase naming no declared account",
      spend: { bankAccountHint: "NOPE" },
      delta: -AMOUNT_VND,
      reported: [-AMOUNT_VND],
    },
  ])("still reports $name", async ({ spend, delta, reported }) => {
    const s = await setup();
    await s.arrive("r1", spend);
    expect(await s.check(delta)).toEqual(reported);
    await s.app.close();
  });

  it.each([
    { name: "still open", close: false },
    { name: "already closed", close: true },
  ])("still reports the gap of a rejected read ($name)", async ({ close }) => {
    const s = await setup();
    await s.arrive("r1");
    s.rejected.add("r1");
    if (close) {
      await s.deadline();
      expect(s.record().anomalies[0]!.closedReason).toBe("receipt_rejected");
    }
    expect(await s.check(-AMOUNT_VND)).toEqual([-AMOUNT_VND]);
    await s.app.close();
  });

  it("stores no snapshot while a rejection cannot be checked, so a retry is judged", async () => {
    const s = await setup();
    await s.arrive("r1");
    await s.snapshot(START_VND, T0);
    s.ingest.down = true;
    expect((await s.snapshot(START_VND - AMOUNT_VND - 50_000, T1)).statusCode).toBe(500);
    expect(s.gaps()).toEqual([]);
    s.ingest.down = false;
    await s.snapshot(START_VND - AMOUNT_VND - 50_000, T1);
    expect(s.gaps()).toEqual([-50_000]);
    await s.app.close();
  });

  it("does not ask ingest about a purchase outside the checked period", async () => {
    const s = await setup();
    await s.arrive("r1");
    await s.snapshot(START_VND, T1);
    s.ingest.down = true;
    expect((await s.snapshot(START_VND, T2)).statusCode).toBe(200);
    expect(s.gaps()).toEqual([]);
    await s.app.close();
  });
});
