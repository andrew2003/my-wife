import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  BankAccountListResponseSchema,
  BankAccountResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp } from "../src/app";
import { MemorySampleBudgetStore } from "../src/onboarding";
import { issueFundingCode } from "../src/transfer-codes";

const input = (over: Record<string, unknown> = {}) => ({
  kind: "spending",
  name: "Daily",
  code: "CT",
  bankBin: "970436",
  accountNumber: "1234567890123",
  holderName: "TRAN THI B",
  mailSender: "no-reply@vcb.example",
  mailSubjectKeyword: "Transaction",
  ...over,
});

async function setup(sequence?: number) {
  const store = new MemorySampleBudgetStore();
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    now: () => new Date("2026-03-02T10:00:00Z"),
    publish: () => undefined,
  });
  await app.onOnboardingStepCompleted({
    id: "e1",
    type: "onboarding.step_completed",
    occurredAt: "2026-03-02T09:00:00Z",
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = store.get("u1")!;
  if (sequence !== undefined) record.cycle.sequence = sequence;
  const call = (method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) =>
    app.inject({
      method,
      url,
      headers: { "x-user-id": "u1" },
      ...(payload === undefined ? {} : { payload }),
    });
  /** The funding code of each answer: create or update. */
  const save = async (method: "POST" | "PUT", url: string, body: Record<string, unknown>) => {
    const res = await call(method, url, body);
    const parsed = BankAccountResponseSchema.parse(res.json());
    if (!parsed.ok) throw new Error(res.body);
    return { account: parsed.data.account, raw: res.json().data.account as object };
  };
  const list = async () => {
    const res = await call("GET", "/budget/accounts");
    const parsed = BankAccountListResponseSchema.parse(res.json());
    if (!parsed.ok) throw new Error(res.body);
    return { accounts: parsed.data.accounts, raw: res.json().data.accounts as object[] };
  };
  return { record, save, list };
}

/** A next-cycle draft as `next-cycle.ts` stores it, on a current cycle in `state`. */
function withState(
  record: Awaited<ReturnType<typeof setup>>["record"],
  state: "awaiting_funds" | "running" | "closing" | "closed",
  nextSequence?: number,
) {
  record.cycle.state = state;
  if (nextSequence === undefined) return;
  record.nextDraft = {
    cycle: { ...record.cycle, id: "next", sequence: nextSequence, state: "draft" },
    categories: [],
    announced: true,
  };
}

describe("funding code on the bank account answers", () => {
  it.each([
    { sequence: 1, code: "ct", expected: "MW-F-C01-CT" },
    { sequence: 4, code: "PS", expected: "MW-F-C04-PS" },
    { sequence: 12, code: "SV", expected: "MW-F-C12-SV" },
  ])(
    "created, updated and listed: cycle $sequence, account $code gives $expected",
    async ({ sequence, code, expected }) => {
      const { save, list } = await setup(sequence);
      const created = await save("POST", "/budget/accounts", input({ code }));
      expect(created.account.fundingCode).toBe(expected);
      expect((await list()).accounts.map((a) => a.fundingCode)).toEqual([expected]);
      const updated = await save(
        "PUT",
        `/budget/accounts/${created.account.id}`,
        input({ code, name: "Renamed" }),
      );
      expect(updated.account.fundingCode).toBe(expected);
    },
  );

  it("is the code the approval issues, also for an account that holds no category", async () => {
    const { save, list } = await setup(3);
    await save("POST", "/budget/accounts", input({ kind: "penalty_savings", code: "PS" }));
    await save("POST", "/budget/accounts", input({ accountNumber: "2234567890" }));
    expect((await list()).accounts.map((a) => a.fundingCode)).toEqual(
      ["PS", "CT"].map((accountCode) => issueFundingCode({ cycleSequence: 3, accountCode })),
    );
  });

  it("follows the account code when it is edited", async () => {
    const { save } = await setup();
    const { account } = await save("POST", "/budget/accounts", input());
    const updated = await save("PUT", `/budget/accounts/${account.id}`, input({ code: "ZZ" }));
    expect(updated.account.fundingCode).toBe("MW-F-C01-ZZ");
  });

  it.each(["awaiting_funds", "running", "closing", "closed"] as const)(
    "is absent without a draft cycle (current cycle %s)",
    async (state) => {
      const { record, save, list } = await setup();
      const created = await save("POST", "/budget/accounts", input());
      withState(record, state);
      expect((await list()).raw[0]).not.toHaveProperty("fundingCode");
      const updated = await save(
        "PUT",
        `/budget/accounts/${created.account.id}`,
        input({ name: "Renamed" }),
      );
      expect(updated.raw).not.toHaveProperty("fundingCode");
      const added = await save(
        "POST",
        "/budget/accounts",
        input({ kind: "savings", code: "SV", accountNumber: "2234567890" }),
      );
      expect(added.raw).not.toHaveProperty("fundingCode");
    },
  );

  it.each(["running", "closing", "closed"] as const)(
    "is the next draft's code while the current cycle is %s",
    async (state) => {
      const { record, save, list } = await setup(4);
      withState(record, state, 5);
      const created = await save("POST", "/budget/accounts", input());
      expect(created.account.fundingCode).toBe("MW-F-C05-CT");
      expect((await list()).accounts[0]!.fundingCode).toBe("MW-F-C05-CT");
    },
  );
});
