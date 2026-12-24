/**
 * #1658: a question asked in quiet hours reaches chat only when they end, so its deadline must
 * not run out before that (spec 31 section 1; the expiry clock starts at delivery).
 */
import { describe, expect, it } from "vitest";
import type { EventEnvelope, SettingKey } from "@my-wife/contracts";
import { createBankEventHandler } from "../src/bank-event-wiring";
import { createForeignCardHandler } from "../src/foreign-card";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { questionDeadline, questionDeadlineFromSettings } from "../src/quiet-deadline";
import {
  createUnknownDeadlineJob,
  createUnknownSpendHandlers,
  type UnknownReceipt,
} from "../src/unknown-spend";

const HOUR_MS = 3_600_000;
const NIGHT = { from: "23:00", to: "06:30" };
/** Local times below are in Asia/Ho_Chi_Minh (UTC+7). */
const at = (local: string) => new Date(`${local}:00+07:00`);

describe("questionDeadline", () => {
  it.each([
    // [name, asked, deadline, expected], window 1 h, quiet 23:00-06:30
    ["asked and due in quiet hours", "2026-03-05T02:00", "2026-03-05T03:00", "2026-03-05T07:30"],
    ["asked before midnight", "2026-03-04T23:30", "2026-03-05T00:30", "2026-03-05T07:30"],
    ["asked at the first quiet minute", "2026-03-04T23:00", "2026-03-05T00:00", "2026-03-05T07:30"],
    ["due exactly when quiet ends", "2026-03-05T05:30", "2026-03-05T06:30", "2026-03-05T07:30"],
    [
      "already overdue when asked at night",
      "2026-03-05T02:00",
      "2026-03-04T20:00",
      "2026-03-05T07:30",
    ],
    ["due after quiet hours end", "2026-03-05T06:00", "2026-03-05T07:00", "2026-03-05T07:00"],
    [
      "seen at 06:30, due the next night",
      "2026-03-05T02:00",
      "2026-03-06T02:00",
      "2026-03-06T02:00",
    ],
    ["seen before quiet hours", "2026-03-04T22:30", "2026-03-04T23:30", "2026-03-04T23:30"],
    ["asked when quiet hours end", "2026-03-05T06:30", "2026-03-05T07:30", "2026-03-05T07:30"],
    ["asked by day", "2026-03-05T14:00", "2026-03-05T15:00", "2026-03-05T15:00"],
  ])("%s", (_name, asked, deadline, expected) => {
    const result = questionDeadline({
      askedAt: at(asked),
      deadline: at(deadline),
      windowHours: 1,
      quietHours: NIGHT,
      timeZone: "Asia/Ho_Chi_Minh",
    });
    expect(result.toISOString()).toBe(at(expected).toISOString());
  });

  it.each([
    [
      "a window inside one day",
      { from: "12:00", to: "14:00" },
      "2026-03-05T12:10",
      "2026-03-05T15:00",
    ],
    ["an empty window", { from: "06:00", to: "06:00" }, "2026-03-05T12:10", "2026-03-05T13:10"],
  ])("handles %s", (_name, quietHours, asked, expected) => {
    const result = questionDeadline({
      askedAt: at(asked),
      deadline: new Date(at(asked).getTime() + HOUR_MS),
      windowHours: 1,
      quietHours,
      timeZone: "Asia/Ho_Chi_Minh",
    });
    expect(result.toISOString()).toBe(at(expected).toISOString());
  });

  it("finds the end of quiet hours across a clock change", () => {
    // Europe/Berlin, 2026-03-29: 02:00 jumps to 03:00, so 06:30 local is 04:30 UTC.
    const result = questionDeadline({
      askedAt: new Date("2026-03-29T00:30:00Z"),
      deadline: new Date("2026-03-29T01:30:00Z"),
      windowHours: 1,
      quietHours: NIGHT,
      timeZone: "Europe/Berlin",
    });
    expect(result.toISOString()).toBe("2026-03-29T05:30:00.000Z");
  });

  it.each([
    ["no settings", {}, "2026-03-05T07:30"],
    ["invalid quiet hours", { "notify.quiet_hours": { from: "x" } }, "2026-03-05T07:30"],
    [
      "the user's quiet hours",
      { "notify.quiet_hours": { from: "01:00", to: "08:00" } },
      "2026-03-05T09:00",
    ],
    ["another time zone", { "calendar.time_zone": "UTC" }, "2026-03-05T03:00"],
  ])("reads %s", (_name, settings, expected) => {
    const result = questionDeadlineFromSettings(
      settings as Partial<Record<SettingKey, unknown>>,
      at("2026-03-05T02:00"),
      at("2026-03-05T03:00"),
      1,
    );
    expect(result).toBe(at(expected).toISOString());
  });
});

const ASKED = at("2026-03-05T02:00");
const SETTINGS_1H = {
  "budget.unknown_deadline_hours": 1,
  "budget.cash_allocation_deadline_hours": 1,
};
/** 06:30 local plus the one hour window. */
const EXPECTED = at("2026-03-05T07:30").toISOString();

async function seeded() {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  const newId = () => `id-${++n}`;
  const published: EventEnvelope[] = [];
  const deps = {
    store,
    now: () => ASKED,
    newId,
    publish: (e: EventEnvelope) => void published.push(e),
    readSettings: async () => SETTINGS_1H,
  };
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => at("2026-03-04T12:00"),
    newId,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: ASKED.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  store.get("u1")!.cycle.state = "running";
  const asked = () =>
    published.find((e) => e.type === "ask.budget_category") as EventEnvelope<"ask.budget_category">;
  return { store, deps, asked };
}

function parsed(memo: string, currency: string): EventEnvelope {
  return {
    id: "ev-1",
    type: "receipt.parsed",
    occurredAt: ASKED.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: {
      receiptId: "r1",
      bankTransactionRef: "ref-1",
      bankAccountHint: "MAIN",
      direction: "out",
      amountVnd: 200_000,
      currency,
      counterparty: null,
      memo,
      occurredAt: ASKED.toISOString(),
      source: "email",
      fxProvisional: false,
    },
  } as unknown as EventEnvelope;
}

describe("a category question asked in quiet hours", () => {
  it("keeps an unknown expense open until the user could answer", async () => {
    const s = await seeded();
    const receipt: UnknownReceipt = {
      bankTransactionRef: "ref-1",
      bankAccountHint: "MAIN",
      direction: "out",
      amountVnd: 80_000,
      occurredAt: ASKED.toISOString(),
      memo: "coffee shop",
      counterparty: null,
    };
    const handlers = createUnknownSpendHandlers({ ...s.deps, readReceipt: async () => receipt });
    await handlers.onReceiptUnknown({
      id: "ev-r1",
      type: "receipt.unknown",
      occurredAt: ASKED.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { receiptId: "r1", templateFingerprint: "fp", sender: "alerts@bank.example" },
    } as unknown as EventEnvelope);
    expect(s.store.get("u1")!.anomalies[0]!.expiresAt).toBe(EXPECTED);
    expect(s.asked().payload.expiresAt).toBe(EXPECTED);

    const job = createUnknownDeadlineJob(s.deps);
    expect(await job.run("u1", at("2026-03-05T07:29"))).toEqual({ booked: 0 });
    expect(await job.run("u1", at("2026-03-05T07:30"))).toEqual({ booked: 1 });
  });

  it.each([
    ["foreign card payment", createForeignCardHandler, parsed("GOOGLE*YouTube", "USD")],
    [
      "cash withdrawal",
      (deps: Parameters<typeof createForeignCardHandler>[0]) =>
        createBankEventHandler({ ...deps, locale: "en" }),
      parsed("ATM withdrawal", "VND"),
    ],
  ])("does not book a %s before the user could answer", async (_name, create, event) => {
    const s = await seeded();
    await create(s.deps)(event);
    expect(s.store.get("u1")!.transactions[0]!.allocationDeadlineAt).toBe(EXPECTED);
    expect(s.asked().payload.expiresAt).toBe(EXPECTED);

    const job = createUnknownDeadlineJob(s.deps);
    expect(await job.run("u1", at("2026-03-05T07:29"))).toEqual({ booked: 0 });
    expect(await job.run("u1", at("2026-03-05T07:30"))).toEqual({ booked: 1 });
  });
});
