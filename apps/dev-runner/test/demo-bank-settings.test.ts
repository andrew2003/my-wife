import { describe, expect, it } from "vitest";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { BankMailSettingSchema } from "@my-wife/contracts";
import { MemoryBankMailStore, MemoryIngestStore } from "@my-wife/ingest";
import { createMemoryPlanStore } from "@my-wife/schedule";
import { DEMO_BANK_SENDER, DEMO_BANK_SENDER_KEY } from "../src/demo-bank-mail";
import { seedDemoData } from "../src/demo-data";
import { DEMO_USER_ID } from "../src/demo-state";

const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");

describe("demo bank mail settings (MW-542)", () => {
  it("holds a read test for CT and HD, none for TP, and is idempotent", async () => {
    const budget = { store: new MemorySampleBudgetStore(), menus: new MemoryWeeklyMenuStore() };
    const bankMail = new MemoryBankMailStore();
    const deps = {
      userId: DEMO_USER_ID,
      now: () => CANVAS_NOW,
      locale: "vi" as const,
      budget,
      planStore: createMemoryPlanStore(),
      receipts: new MemoryIngestStore(),
      bankMail,
    };
    await seedDemoData(deps);
    await seedDemoData(deps);
    const accounts = budget.store.get(DEMO_USER_ID)!.accounts;
    const settings = await bankMail.listByUser(DEMO_USER_ID);
    expect(settings.map((s) => s.bankAccountId)).toEqual(
      accounts.filter((a) => a.kind === "spending").map((a) => a.id),
    );
    for (const { userId: _userId, ...setting } of settings) {
      const account = accounts.find((a) => a.id === setting.bankAccountId)!;
      // The sender the demo registers in the admin sender map.
      expect(account.mailSender).toBe(DEMO_BANK_SENDER);
      expect(BankMailSettingSchema.parse({ ...setting, dkimVerified: true })).toMatchObject({
        senderKey: DEMO_BANK_SENDER_KEY,
        senderAddress: DEMO_BANK_SENDER,
        bankBin: account.bankBin,
        bankAccountHint: account.accountNumber.slice(-4),
        testState: "read",
      });
    }
  });
});
