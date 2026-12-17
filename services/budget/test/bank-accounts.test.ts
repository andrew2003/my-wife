import { describe, expect, it } from "vitest";
import type { BankAccount, EventEnvelope } from "@my-wife/contracts";
import { BankAccountSchema, BudgetOverviewResponseSchema } from "@my-wife/contracts";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import {
  accountDetailsComplete,
  buildAccountQr,
  maskAccountNumber,
  toPublicAccount,
} from "../src/bank-accounts";
import { parseTlv } from "../src/transfer-qr";

async function seeded(locale: "vi" | "en" = "en") {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale,
    now: () => new Date("2026-03-02T10:00:00Z"),
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: "2026-03-02T09:00:00Z",
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  return store.get("u1")!;
}

describe("bank account details", () => {
  it("stores bank, full number, holder and mail settings on every account", async () => {
    const record = await seeded();
    for (const a of record.accounts) {
      expect(BankAccountSchema.safeParse(a).success).toBe(true);
      expect(a.bankBin).toMatch(/^\d{6}$/);
      expect(a.accountNumber).toMatch(/^\d{8,19}$/);
      expect(a.holderName.length).toBeGreaterThan(0);
      expect(a.mailSender.length).toBeGreaterThan(0);
      expect(a.mailSubjectKeyword.length).toBeGreaterThan(0);
      expect(accountDetailsComplete(a)).toBe(true);
    }
  });

  it("gives every category exactly one managing account that exists", async () => {
    const record = await seeded();
    const ids = new Set(record.accounts.map((a) => a.id));
    for (const c of record.categories) expect(ids.has(c.bankAccountId)).toBe(true);
  });

  it("uses made-up numbers that are distinct per account, in both locales", async () => {
    for (const locale of ["vi", "en"] as const) {
      const record = await seeded(locale);
      const numbers = record.accounts.map((a) => a.accountNumber);
      expect(new Set(numbers).size).toBe(numbers.length);
      for (const a of record.accounts) {
        expect(a.bankBin).toBe("970400");
        expect(a.accountNumber.startsWith("999")).toBe(true);
      }
    }
  });

  it.each([
    ["9990000123", "******0123"],
    ["1234", "1234"],
    ["12", "**"],
  ])("masks %s as %s", (full, masked) => {
    expect(maskAccountNumber(full)).toBe(masked);
  });

  it("never exposes the full number in the public view or its JSON", async () => {
    const [a] = (await seeded()).accounts;
    const view = toPublicAccount(a!);
    expect(JSON.stringify(view)).not.toContain(a!.accountNumber);
    expect(view.accountNumberMasked).toBe(maskAccountNumber(a!.accountNumber));
  });

  it("builds a VietQR code from the account", async () => {
    const [a] = (await seeded()).accounts;
    const tags = parseTlv(buildAccountQr(a as BankAccount, 500_000, "MW-F-C1-SP"));
    const beneficiary = parseTlv(parseTlv(tags["38"]!)["01"]!);
    expect(beneficiary["00"]).toBe(a!.bankBin);
    expect(beneficiary["01"]).toBe(a!.accountNumber);
    expect(tags["54"]).toBe("500000");
  });

  it("flags incomplete details", async () => {
    const [a] = (await seeded()).accounts;
    expect(accountDetailsComplete({ ...a!, holderName: " " })).toBe(false);
    expect(accountDetailsComplete({ ...a!, mailSender: "" })).toBe(false);
  });
});

describe("GET /budget/overview", () => {
  it("never contains a full account number", async () => {
    const store = new MemorySampleBudgetStore();
    let n = 0;
    await createOnboardingHandler({
      sampleAccounts: true,
      store,
      locale: "en",
      now: () => new Date("2026-03-05T10:00:00Z"),
      newId: () => `id-${++n}`,
      publish: () => undefined,
    })({
      id: "e0",
      type: "onboarding.step_completed",
      occurredAt: "2026-03-05T10:00:00Z",
      userId: "u1",
      schemaVersion: 1,
      payload: { step: "qa_templates", skipped: true },
    } as EventEnvelope);
    const app = await createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
      { store, now: () => new Date("2026-03-05T10:00:00Z") },
    );
    const res = await app.inject({
      method: "GET",
      url: "/budget/overview",
      headers: { "x-user-id": "u1" },
    });
    expect(res.statusCode).toBe(200);
    expect(BudgetOverviewResponseSchema.safeParse(res.json()).success).toBe(true);
    for (const a of store.get("u1")!.accounts) expect(res.body).not.toContain(a.accountNumber);
    expect(res.body).toContain("accountNumberMasked");
  });
});
