import { describe, expect, it } from "vitest";
import type { EventEnvelope, SettingKey } from "@my-wife/contracts";
import {
  buildFundRequests,
  createContractSignedHandler,
  createCycleApprover,
} from "../src/approval";
import { openedFirstDay, weekIndexIn } from "../src/cycle-week";
import { createFundingHandler } from "../src/funding";
import { createNextCycleDrafter } from "../src/next-cycle";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createReceiptHandler } from "../src/accounts";

const HCM = "Asia/Ho_Chi_Minh";
// Thursday 2026-03-05 in Ho Chi Minh City: the drafted first day.
const DRAFTED_AT = new Date("2026-03-05T03:00:00Z");

describe("openedFirstDay", () => {
  const rows = [
    { name: "before the drafted day", at: "2026-03-01T03:00:00Z", expected: "2026-03-05" },
    { name: "on the drafted day", at: "2026-03-05T03:00:00Z", expected: "2026-03-05" },
    { name: "six days late", at: "2026-03-11T16:59:59Z", expected: "2026-03-05" },
    { name: "a week late at local midnight", at: "2026-03-11T17:00:00Z", expected: "2026-03-12" },
    { name: "mid-week two weeks late", at: "2026-03-22T03:00:00Z", expected: "2026-03-19" },
    { name: "exactly three weeks late", at: "2026-03-26T03:00:00Z", expected: "2026-03-26" },
    { name: "across a month and year end", at: "2027-01-01T03:00:00Z", expected: "2026-12-31" },
  ];
  it.each(rows)("$name", ({ at, expected }) => {
    expect(openedFirstDay("2026-03-05", new Date(at), HCM)).toBe(expected);
  });

  it("counts the opening day in the given time zone", () => {
    const at = new Date("2026-03-11T17:00:00Z");
    expect(openedFirstDay("2026-03-05", at, "UTC")).toBe("2026-03-05");
  });
});

/** Drafts and signs a cycle on 2026-03-05, then funds it in full at `fundedAt`. */
async function openAt(fundedAt: string, settings: Partial<Record<SettingKey, unknown>> = {}) {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  const newId = () => `id-${++n}`;
  const envelope = (type: string, payload: unknown, id = type) =>
    ({
      id,
      type,
      occurredAt: DRAFTED_AT.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload,
    }) as EventEnvelope;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => DRAFTED_AT,
    newId,
    publish: () => undefined,
  })(envelope("onboarding.step_completed", { step: "qa_templates", skipped: true }));
  const record = store.get("u1")!;
  const cycleId = record.cycle.id;
  await createContractSignedHandler({ store })(
    envelope("contract.signed", { contractId: "c-1", cycleId }),
  );
  const confirm = createReceiptHandler({ store, now: () => DRAFTED_AT });
  for (const a of record.accounts) {
    await confirm(
      envelope(
        "receipt.parsed",
        { bankAccountHint: a.code, bankTransactionRef: `t-${a.code}` },
        `e-${a.code}`,
      ),
    );
  }
  const approved = await createCycleApprover({
    store,
    now: () => DRAFTED_AT,
    publish: () => undefined,
  })({ userId: "u1", cycleId, commitmentId: "c-1" });
  if (!approved.ok) throw new Error(approved.error.code);
  const unlock = structuredClone(store.get("u1")!.penaltySavingsUnlock);

  const published: { type: string; firstDay: string; storedFirstDay: string }[] = [];
  const fail = { publish: false };
  const funding = createFundingHandler({
    store,
    now: () => new Date(fundedAt),
    readSettings: async () => settings,
    publish: (e) => {
      if (fail.publish) throw new Error("bus down");
      published.push({
        type: e.type,
        firstDay: (e as EventEnvelope<"cycle.opened">).payload.firstDay,
        storedFirstDay: store.get("u1")!.cycle.firstDay,
      });
    },
  });
  const transfers = buildFundRequests({
    sequence: 1,
    accounts: record.accounts,
    categories: record.categories,
  }).filter((t) => t.requiredVnd > 0);
  const fund = async (suffix = "") => {
    for (const t of transfers) {
      await funding(
        envelope(
          "receipt.parsed",
          {
            receiptId: `r-${t.bankAccountId}${suffix}`,
            bankTransactionRef: `f-${t.bankAccountId}${suffix}`,
            bankAccountHint: "X",
            direction: "in",
            amountVnd: t.requiredVnd,
            currency: "VND",
            counterparty: null,
            memo: t.memo,
            occurredAt: fundedAt,
            source: "email",
            fxProvisional: false,
          },
          `f-${t.bankAccountId}${suffix}`,
        ),
      );
    }
  };
  return { store, fund, published, fail, unlock, newId };
}

const moves = (store: MemorySampleBudgetStore) =>
  store.get("u1")!.audit.filter((a) => a.action === "first_day_moved");

describe("late-funded cycle", () => {
  it("moves first_day before cycle.opened is published, with an audit record", async () => {
    const s = await openAt("2026-03-21T03:00:00Z");
    await s.fund();
    expect(s.published).toEqual([
      { type: "cycle.opened", firstDay: "2026-03-19", storedFirstDay: "2026-03-19" },
    ]);
    expect(moves(s.store)).toEqual([
      expect.objectContaining({
        detail: { cycleId: s.store.get("u1")!.cycle.id, from: "2026-03-05", to: "2026-03-19" },
      }),
    ]);
  });

  it("opens in week 1, with the full week 1 limit, when funded mid-week", async () => {
    const s = await openAt("2026-03-21T03:00:00Z");
    const before = structuredClone(s.store.get("u1")!.plan);
    await s.fund();
    const record = s.store.get("u1")!;
    expect(weekIndexIn(record, new Date("2026-03-21T03:00:00Z"), HCM)).toBe(1);
    expect(record.plan).toEqual(before);
  });

  it("keeps the drafted date when funded within the first week", async () => {
    const s = await openAt("2026-03-11T03:00:00Z");
    await s.fund();
    expect(s.published.map((p) => p.firstDay)).toEqual(["2026-03-05"]);
    expect(moves(s.store)).toHaveLength(0);
  });

  it("uses the user's time zone setting", async () => {
    const s = await openAt("2026-03-11T17:00:00Z", { "calendar.time_zone": "UTC" });
    await s.fund();
    expect(s.published.map((p) => p.firstDay)).toEqual(["2026-03-05"]);
  });

  it("does not move the signed penalty savings unlock date", async () => {
    const s = await openAt("2026-03-21T03:00:00Z");
    await s.fund();
    expect(s.unlock).toBeDefined();
    expect(s.store.get("u1")!.penaltySavingsUnlock).toEqual(s.unlock);
  });

  it("publishes the moved date once, also after a failed publish", async () => {
    const s = await openAt("2026-03-21T03:00:00Z");
    s.fail.publish = true;
    await expect(s.fund()).rejects.toThrow("bus down");
    s.fail.publish = false;
    await s.fund("-again");
    await s.fund("-more");
    expect(s.published.map((p) => p.firstDay)).toEqual(["2026-03-19"]);
    expect(moves(s.store)).toHaveLength(1);
  });

  it("drafts the next cycle from the moved date", async () => {
    const s = await openAt("2026-03-21T03:00:00Z");
    await s.fund();
    const { weeks } = s.store.get("u1")!.cycle;
    const lastWeek = new Date(Date.parse("2026-03-19T03:00:00Z") + (weeks - 1) * 7 * 86_400_000);
    const next = await createNextCycleDrafter({
      store: s.store,
      now: () => lastWeek,
      newId: s.newId,
      publish: () => undefined,
    })({ userId: "u1" });
    expect(next).toMatchObject({ ok: true });
    const expected = new Date(Date.parse("2026-03-19T00:00:00Z") + weeks * 7 * 86_400_000);
    expect(s.store.get("u1")!.nextDraft!.cycle.firstDay).toBe(expected.toISOString().slice(0, 10));
  });
});
