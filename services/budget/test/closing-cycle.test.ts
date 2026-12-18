import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createForeignCardHandler } from "../src/foreign-card";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createTransactionReclassifier } from "../src/over-limit";
import { buildOverview } from "../src/overview";
import { createRefundTransferHandler } from "../src/refund-wiring";
import { getCategoryBalances } from "../src/transactions";
import {
  createUnknownDeadlineJob,
  createUnknownSpendHandlers,
  type UnknownReceipt,
} from "../src/unknown-spend";

const NOW = new Date("2026-03-05T10:00:00Z");
const later = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);
type State = "draft" | "awaiting_funds" | "running" | "closing" | "closed";

const event = (type: string, id: string, payload: object): EventEnvelope =>
  ({
    id,
    type,
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

const receipt = (ref: string, direction: "in" | "out", amountVnd: number) =>
  event("receipt.parsed", `ev-${ref}`, {
    receiptId: `r-${ref}`,
    bankTransactionRef: ref,
    bankAccountHint: "MAIN",
    direction,
    amountVnd,
    currency: direction === "out" ? "USD" : "VND",
    counterparty: "GOOGLE*YouTube",
    memo: "GOOGLE*YouTube",
    occurredAt: NOW.toISOString(),
    source: "email",
    fxProvisional: false,
  });

async function seeded() {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  const newId = () => `id-${++n}`;
  const published: EventEnvelope[] = [];
  const fail = { publish: false };
  const publish = (e: EventEnvelope) => {
    if (fail.publish) throw new Error("bus down");
    published.push(e);
  };
  const deps = { store, now: () => NOW, newId, publish };
  await createOnboardingHandler({ ...deps, sampleAccounts: true, locale: "en" })(
    event("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }),
  );
  const record = () => store.get("u1")!;
  record().cycle.state = "running";
  record().cycle.openedAt = "2026-03-01T00:00:00Z";
  record().cycle.firstDay = "2026-03-02";
  const unknown = createUnknownSpendHandlers({
    ...deps,
    readReceipt: async (_u, id): Promise<UnknownReceipt> => ({
      bankTransactionRef: `ref-${id}`,
      bankAccountHint: "MAIN",
      direction: "out",
      amountVnd: 80_000,
      occurredAt: NOW.toISOString(),
      memo: "coffee shop",
      counterparty: null,
    }),
  });
  const onUnknown = (id: string) =>
    unknown.onReceiptUnknown(event("receipt.unknown", `ev-${id}`, { receiptId: id }));
  const foreign = createForeignCardHandler(deps);
  const refund = createRefundTransferHandler(deps);
  const receive = async (e: EventEnvelope) => {
    await foreign(e);
    await refund(e);
  };
  const job = createUnknownDeadlineJob(deps);
  const reclassify = createTransactionReclassifier(deps);
  const overview = () => buildOverview(record(), NOW, 1_000);
  const spent = (categoryId: string) =>
    getCategoryBalances(record()).find((b) => b.categoryId === categoryId)!.spentVnd;
  const variable = () => record().categories.filter((c) => c.kind === "variable");
  const ofType = (type: string) => published.filter((e) => e.type === type);
  return {
    record,
    unknown,
    onUnknown,
    receive,
    job,
    reclassify,
    overview,
    spent,
    variable,
    ofType,
    fail,
  };
}

describe("unknown expenses of a closing cycle (#876)", () => {
  it.each<{ state: State; hours: number; booked: number; open: number }>([
    { state: "running", hours: 24, booked: 1, open: 0 },
    { state: "closing", hours: 23, booked: 0, open: 1 },
    { state: "closing", hours: 24, booked: 1, open: 0 },
    { state: "closing", hours: 100, booked: 1, open: 0 },
    { state: "closed", hours: 24, booked: 0, open: 0 },
  ])("$state after $hours h: booked $booked, open $open", async (row) => {
    const s = await seeded();
    await s.onUnknown("r1");
    s.record().cycle.state = row.state;
    await s.job.run("u1", later(row.hours));
    await s.job.run("u1", later(row.hours));
    expect(s.record().transactions).toHaveLength(row.booked);
    expect(s.record().anomalies.filter((a) => a.state === "open")).toHaveLength(row.open);
    expect(s.ofType("txn.recorded")).toHaveLength(row.booked);
  });

  it("books into the closing cycle with an audit record and offers the categories", async () => {
    const s = await seeded();
    await s.onUnknown("r1");
    s.record().cycle.state = "closing";
    expect(s.overview().anomalies[0]).toMatchObject({
      expense: { offeredCategoryIds: s.variable().map((c) => c.id) },
    });
    await s.job.run("u1", later(24));
    const txn = s.record().transactions[0]!;
    expect(txn).toMatchObject({ cycleId: s.record().cycle.id, amountVnd: 80_000 });
    expect(s.spent(txn.categoryId!)).toBe(80_000);
    expect(s.record().audit.map((a) => a.action)).toContain("anomaly_resolved");
    expect(s.record().audit.map((a) => a.action)).not.toContain("anomaly_closed");
  });

  it("accepts the user's answer while the cycle is closing", async () => {
    const s = await seeded();
    await s.onUnknown("r1");
    s.record().cycle.state = "closing";
    const category = s.variable()[0]!;
    const result = await s.unknown.answer("u1", s.record().anomalies[0]!.id, category.id);
    expect(result).toMatchObject({ status: "booked", categoryId: category.id });
    expect(s.spent(category.id)).toBe(80_000);
  });

  it("asks on a redelivery when the first publish failed before closing", async () => {
    const s = await seeded();
    s.fail.publish = true;
    await expect(s.onUnknown("r1")).rejects.toThrow();
    s.fail.publish = false;
    s.record().cycle.state = "closing";
    await s.onUnknown("r1");
    expect(s.ofType("ask.budget_category")).toHaveLength(1);
    expect(s.record().heldReceipts ?? []).toHaveLength(0);
  });
});

describe("first category of a foreign card payment (#876)", () => {
  it.each<{ state: State; result: string; spentVnd: number }>([
    { state: "running", result: "reclassified", spentVnd: 250_000 },
    { state: "closing", result: "reclassified", spentVnd: 250_000 },
    { state: "closed", result: "not_allowed", spentVnd: 0 },
  ])("$state cycle: $result", async (row) => {
    const s = await seeded();
    await s.receive(receipt("f1", "out", 250_000));
    s.record().cycle.state = row.state;
    const category = s.variable()[0]!;
    const txn = s.record().transactions[0]!;
    expect(await s.reclassify("u1", txn.id, category.id)).toBe(row.result);
    expect(s.spent(category.id)).toBe(row.spentVnd);
  });

  it("counts it once, in that category, and audits the assignment", async () => {
    const s = await seeded();
    await s.receive(receipt("f1", "out", 250_000));
    const category = s.variable()[0]!;
    const { id } = s.record().transactions[0]!;
    expect(await s.reclassify("u1", id, category.id)).toBe("reclassified");
    expect(await s.reclassify("u1", id, category.id)).toBe("unchanged");
    expect(s.spent(category.id)).toBe(250_000);
    const view = s.overview();
    expect(view.cycleSpentVnd).toBe(250_000);
    expect(view.weekSpentVnd).toBe(250_000);
    expect(view.todaySpentVnd).toBe(250_000);
    expect(s.record().audit.filter((a) => a.action === "transaction_reclassified")).toEqual([
      expect.objectContaining({
        detail: expect.objectContaining({ fromCategoryId: "", toCategoryId: category.id }),
      }),
    ]);
  });

  it("recomputes a week that already closed", async () => {
    const s = await seeded();
    const category = s.variable()[0]!;
    await s.receive(receipt("f1", "out", category.cycleLimitVnd));
    s.record().closedWeeks.push({ cycleId: s.record().cycle.id, weekIndex: 1 });
    await s.reclassify("u1", s.record().transactions[0]!.id, category.id);
    expect(s.record().overspends).toEqual([
      expect.objectContaining({ categoryId: category.id, weekIndex: 1 }),
    ]);
  });

  it("does not give a first category to any other uncategorized row", async () => {
    const s = await seeded();
    await s.receive(receipt("f1", "out", 250_000));
    const txn = s.record().transactions[0]!;
    txn.transactionType = "third_party_payment";
    expect(await s.reclassify("u1", txn.id, s.variable()[0]!.id)).toBe("not_allowed");
  });
});

describe("reversed foreign card charge (#876)", () => {
  it.each([
    { name: "not reversed", reversedVnd: 0, spentVnd: 250_000, inVnd: 0 },
    { name: "fully reversed", reversedVnd: 250_000, spentVnd: 0, inVnd: 0 },
    { name: "partly reversed", reversedVnd: 100_000, spentVnd: 150_000, inVnd: 0 },
    { name: "reversed with more", reversedVnd: 260_000, spentVnd: 0, inVnd: 10_000 },
  ])("unassigned, $name: spent $spentVnd", async (row) => {
    const s = await seeded();
    await s.receive(receipt("f1", "out", 250_000));
    if (row.reversedVnd > 0) await s.receive(receipt("f2", "in", row.reversedVnd));
    const view = s.overview();
    expect(view.cycleSpentVnd).toBe(row.spentVnd);
    expect(view.weekSpentVnd).toBe(row.spentVnd);
    expect(view.todaySpentVnd).toBe(row.spentVnd);
    expect(view.cycleRemainingVnd).toBe(view.cycleTotalVnd - row.spentVnd);
    expect(view.cycleInVnd).toBe(row.inVnd);
  });

  it.each([
    { name: "reversal before the assignment", assignFirst: false },
    { name: "reversal after the assignment", assignFirst: true },
  ])("$name leaves the category at the net amount", async ({ assignFirst }) => {
    const s = await seeded();
    await s.receive(receipt("f1", "out", 250_000));
    const category = s.variable()[0]!;
    const { id } = s.record().transactions[0]!;
    if (assignFirst) await s.reclassify("u1", id, category.id);
    await s.receive(receipt("f2", "in", 100_000));
    if (!assignFirst) await s.reclassify("u1", id, category.id);
    expect(s.spent(category.id)).toBe(150_000);
    expect(s.overview().cycleSpentVnd).toBe(150_000);
  });

  it("moves the reversal along when the category is corrected", async () => {
    const s = await seeded();
    await s.receive(receipt("f1", "out", 250_000));
    const [first, second] = s.variable();
    const { id } = s.record().transactions[0]!;
    await s.reclassify("u1", id, first!.id);
    await s.receive(receipt("f2", "in", 250_000));
    await s.reclassify("u1", id, second!.id);
    expect(s.spent(first!.id)).toBe(0);
    expect(s.spent(second!.id)).toBe(0);
    expect(s.overview().cycleSpentVnd).toBe(0);
  });
});
