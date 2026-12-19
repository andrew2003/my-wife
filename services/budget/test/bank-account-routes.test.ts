import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  BankAccountListResponseSchema,
  BankAccountResponseSchema,
  BudgetOverviewResponseSchema,
  DeleteBankAccountResponseSchema,
  UNASSIGNED_ACCOUNT_ID,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp } from "../src/app";
import { MemorySampleBudgetStore } from "../src/onboarding";
import { maskIds } from "./mask-ids";

type Kind = "spending" | "savings" | "penalty_savings";

const SAMPLE_VALUES = [
  "9990000101",
  "9990000102",
  "9990000103",
  "0101",
  "0102",
  "0103",
  "970400",
  "NGUYEN VAN MAU",
  "alerts@bank.example",
  "Balance change",
];

const NUMBER = "1234567890123";

const input = (over: Record<string, unknown> = {}) => ({
  kind: "spending",
  name: "Daily",
  code: "CT",
  bankBin: "970436",
  accountNumber: NUMBER,
  holderName: "TRAN THI B",
  mailSender: "no-reply@vcb.example",
  mailSubjectKeyword: "Transaction",
  ...over,
});

const inputs: Record<Kind, Record<string, unknown>> = {
  spending: input(),
  savings: input({ kind: "savings", code: "SV", accountNumber: "2234567890" }),
  penalty_savings: input({ kind: "penalty_savings", code: "PS", accountNumber: "3234567890" }),
};

async function setup() {
  const store = new MemorySampleBudgetStore();
  const logs: string[] = [];
  const published: EventEnvelope[] = [];
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "trace" }), {
    store,
    now: () => new Date("2026-03-02T10:00:00Z"),
    publish: (e) => void published.push(e),
    logStream: new Writable({
      write(chunk, _enc, done) {
        logs.push(String(chunk));
        done();
      },
    }),
  });
  await app.onOnboardingStepCompleted({
    id: "e1",
    type: "onboarding.step_completed",
    occurredAt: "2026-03-02T09:00:00Z",
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const call = (
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    payload?: Record<string, unknown> | string,
    userId = "u1",
  ) =>
    app.inject({
      method,
      url,
      headers: {
        "x-user-id": userId,
        ...(typeof payload === "string" ? { "content-type": "application/json" } : {}),
      },
      ...(payload === undefined ? {} : { payload }),
    });
  const add = async (body: Record<string, unknown>) => {
    const res = await call("POST", "/budget/accounts", body);
    expect(res.statusCode, res.body).toBe(201);
    return BankAccountResponseSchema.parse(res.json());
  };
  const addId = async (body: Record<string, unknown>) => {
    const parsed = await add(body);
    if (!parsed.ok) throw new Error("not added");
    return parsed.data.account.id;
  };
  const list = async () => {
    const parsed = BankAccountListResponseSchema.parse(
      (await call("GET", "/budget/accounts")).json(),
    );
    if (!parsed.ok) throw new Error("not listed");
    return parsed.data.accounts;
  };
  const record = () => store.get("u1")!;
  /** Short codes of the categories held by the account id. */
  const heldBy = (id: string) =>
    record()
      .categories.filter((c) => c.bankAccountId === id)
      .map((c) => c.shortCode)
      .sort();
  return { app, store, logs, published, call, add, addId, list, record, heldBy };
}

const SPENDING_CODES = ["AG", "AN", "DL", "DP", "GT", "HD", "MS", "YT"];

describe("adding and listing accounts", () => {
  it("stores the account and lists it with the number only masked", async () => {
    const { add, list, call, record, logs } = await setup();
    const added = await add(input({ code: "ct" }));
    expect(added).toMatchObject({
      ok: true,
      data: {
        account: {
          kind: "spending",
          name: "Daily",
          code: "CT",
          bankBin: "970436",
          holderName: "TRAN THI B",
          mailSender: "no-reply@vcb.example",
          mailSubjectKeyword: "Transaction",
          emailNotificationsConfirmed: false,
          accountNumberMasked: "*********0123",
        },
      },
    });
    expect(await list()).toHaveLength(1);
    expect(record().accounts[0]!.accountNumber).toBe(NUMBER);
    for (const url of ["/budget/accounts", "/budget/overview", "/budget/sheet"]) {
      expect(maskIds((await call("GET", url)).body)).not.toContain(NUMBER);
    }
    expect(maskIds(JSON.stringify(record().audit))).not.toContain(NUMBER);
    expect(logs.length).toBeGreaterThan(0);
    expect(maskIds(logs.join(""))).not.toContain(NUMBER);
  });

  it("does not log or echo the number of a malformed or refused request", async () => {
    const { call, logs } = await setup();
    const broken = await call("POST", "/budget/accounts", `{"accountNumber":${NUMBER}x}`);
    expect(broken.statusCode).toBe(400);
    const refused = await call("POST", "/budget/accounts", input({ bankBin: "1" }));
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toEqual({
      code: "budget.account_invalid",
      details: { field: "bankBin" },
    });
    const output = broken.body + refused.body + logs.join("");
    expect(maskIds(output)).not.toContain(NUMBER.slice(0, 8));
  });

  it("needs a signed-in user and a cycle draft", async () => {
    const { app, call } = await setup();
    expect((await app.inject({ method: "GET", url: "/budget/accounts" })).statusCode).toBe(401);
    const res = await call("POST", "/budget/accounts", input(), "stranger");
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("budget.cycle_not_found");
    expect((await call("GET", "/budget/accounts", undefined, "stranger")).json()).toEqual({
      ok: true,
      data: { accounts: [] },
    });
  });
});

describe("account codes", () => {
  it.each([
    ["DC", "budget.account_code_reserved"],
    ["ph", "budget.account_code_reserved"],
    ["MW", "budget.account_code_reserved"],
    ["F", "budget.account_code_reserved"],
    ["C", "budget.account_code_invalid"],
    ["ABCDE", "budget.account_code_invalid"],
    ["C1", "budget.account_code_invalid"],
    ["an", "budget.account_code_taken"],
    ["TK", "budget.account_code_taken"],
    ["sv", "budget.account_code_taken"],
  ])("refuses %s on add and on edit with %s", async (code, error) => {
    const { call, addId, record } = await setup();
    await addId(inputs.savings);
    const before = structuredClone(record().accounts);
    const added = await call("POST", "/budget/accounts", input({ code }));
    expect(added.json().error).toEqual({ code: error, details: { field: "code" } });
    expect(record().accounts).toEqual(before);

    const id = await addId(input());
    const edited = await call("PUT", `/budget/accounts/${id}`, input({ code }));
    expect(edited.json().error).toEqual({ code: error, details: { field: "code" } });
    expect(record().accounts.find((a) => a.id === id)!.code).toBe("CT");
  });

  it("lets an account keep its own code on edit", async () => {
    const { call, addId } = await setup();
    const id = await addId(input());
    expect((await call("PUT", `/budget/accounts/${id}`, input())).statusCode).toBe(200);
  });

  it.each(["MAIN", "SAV", "PEN"])("no placeholder blocks the code %s", async (code) => {
    const { add } = await setup();
    await add(input({ code }));
  });
});

describe("editing", () => {
  it("keeps the stored number when none is sent", async () => {
    const { call, addId, record } = await setup();
    const id = await addId(input());
    const { accountNumber: _omit, ...edit } = input({ name: "Renamed" });
    const res = await call("PUT", `/budget/accounts/${id}`, edit);
    expect(BankAccountResponseSchema.parse(res.json())).toMatchObject({
      data: { account: { name: "Renamed", accountNumberMasked: "*********0123" } },
    });
    expect(record().accounts[0]!.accountNumber).toBe(NUMBER);
  });

  it.each([
    { change: { bankBin: "970415" }, confirmed: false },
    { change: { accountNumber: "9876543210" }, confirmed: false },
    { change: { mailSender: "other@vcb.example" }, confirmed: false },
    { change: { accountNumber: NUMBER }, confirmed: true },
    { change: { name: "Renamed" }, confirmed: true },
    { change: { holderName: "LE VAN C" }, confirmed: true },
    { change: { mailSubjectKeyword: "Alert" }, confirmed: true },
    { change: { code: "ZZ" }, confirmed: true },
  ])("after $change the confirmation is $confirmed", async ({ change, confirmed }) => {
    const { call, addId, record, store } = await setup();
    const id = await addId(input());
    await store.confirmAccountEmail("u1", id, new Date(), "r1");
    const res = await call("PUT", `/budget/accounts/${id}`, input(change));
    expect(res.statusCode, res.body).toBe(200);
    expect(record().accounts[0]!.emailNotificationsConfirmed).toBe(confirmed);
  });
});

describe("sample data is never shown to a real user", () => {
  it("lists no account and no sample value after setup step 2", async () => {
    const { call, list, record } = await setup();
    expect(record().accounts).toEqual([]);
    expect(await list()).toEqual([]);
    const overview = BudgetOverviewResponseSchema.parse(
      (await call("GET", "/budget/overview")).json(),
    );
    expect(overview).toMatchObject({ ok: true, data: { bankAccounts: [] } });
    const sheet = (await call("GET", "/budget/sheet")).json().data.tabs;
    expect(sheet.accounts).toEqual([]);
    for (const row of sheet.categories) {
      expect(row.cells.find((c: { field: string }) => c.field === "account").value).toBeNull();
    }
    for (const url of ["/budget/accounts", "/budget/overview", "/budget/sheet"]) {
      const { body } = await call("GET", url);
      const data = maskIds(body);
      for (const value of SAMPLE_VALUES) expect(data).not.toContain(value);
    }
  });

  it("lists only the accounts the user entered", async () => {
    const { list, addId } = await setup();
    const id = await addId(inputs.penalty_savings);
    expect((await list()).map((a) => a.id)).toEqual([id]);
  });
});

describe("an incomplete plan", () => {
  it.each([
    { entered: [] as Kind[] },
    { entered: ["spending"] as Kind[] },
    { entered: ["penalty_savings"] as Kind[] },
    { entered: ["savings", "penalty_savings"] as Kind[] },
  ])("with accounts $entered cannot be approved or paid", async ({ entered }) => {
    const { app, call, addId, record } = await setup();
    for (const kind of entered) await addId(inputs[kind]);
    for (const a of record().accounts) a.emailNotificationsConfirmed = true;
    const { id: cycleId } = record().cycle;
    await app.onContractSigned({
      id: "c1",
      type: "contract.signed",
      occurredAt: "2026-03-02T10:00:00Z",
      userId: "u1",
      schemaVersion: 1,
      payload: { contractId: "k1", cycleId },
    } as EventEnvelope);

    const checks = (await call("GET", "/budget/plan/checks")).json().data;
    expect(checks.canSign).toBe(false);
    expect(checks.problems.map((p: { code: string }) => p.code)).toContain(
      "category_without_account",
    );
    const approve = await call("POST", "/budget/cycles/approve", { cycleId, commitmentId: "k1" });
    expect(approve.json().error.code).toBe("budget.plan_invalid");
    const transfers = await call("GET", "/budget/transfers");
    expect(transfers.statusCode).toBe(409);
    const funding = await call("GET", "/budget/funding");
    expect(funding.statusCode).toBe(409);
    expect(transfers.body + funding.body).not.toContain("qrPayload");
  });

  it("can be approved once both required kinds are entered and confirmed", async () => {
    const { app, call, addId, record } = await setup();
    await addId(inputs.spending);
    await addId(inputs.penalty_savings);
    for (const a of record().accounts) a.emailNotificationsConfirmed = true;
    const { id: cycleId } = record().cycle;
    await app.onContractSigned({
      id: "c1",
      type: "contract.signed",
      occurredAt: "2026-03-02T10:00:00Z",
      userId: "u1",
      schemaVersion: 1,
      payload: { contractId: "k1", cycleId },
    } as EventEnvelope);
    const res = await call("POST", "/budget/cycles/approve", { cycleId, commitmentId: "k1" });
    expect(res.statusCode, res.body).toBe(200);
  });
});

describe("draft categories follow the accounts", () => {
  it.each([
    {
      order: ["spending"] as Kind[],
      held: { spending: [...SPENDING_CODES, "TK", "TL"] },
      unassigned: ["PT"],
    },
    {
      order: ["penalty_savings"] as Kind[],
      held: { penalty_savings: ["PT"] },
      unassigned: [...SPENDING_CODES, "TK", "TL"],
    },
    {
      order: ["savings"] as Kind[],
      held: { savings: ["TK", "TL"] },
      unassigned: [...SPENDING_CODES, "PT"],
    },
    {
      order: ["penalty_savings", "spending", "savings"] as Kind[],
      held: { penalty_savings: ["PT"], spending: SPENDING_CODES, savings: ["TK", "TL"] },
      unassigned: [],
    },
    {
      order: ["savings", "spending"] as Kind[],
      held: { savings: ["TK", "TL"], spending: SPENDING_CODES },
      unassigned: ["PT"],
    },
  ])("after adding $order", async ({ order, held, unassigned }) => {
    const { addId, heldBy } = await setup();
    const ids = new Map<string, string>();
    for (const kind of order) ids.set(kind, await addId(inputs[kind]));
    for (const [kind, codes] of Object.entries(held)) {
      expect(heldBy(ids.get(kind)!)).toEqual([...codes].sort());
    }
    expect(heldBy(UNASSIGNED_ACCOUNT_ID)).toEqual([...unassigned].sort());
  });

  it("a second account of a kind takes nothing over", async () => {
    const { addId, heldBy } = await setup();
    await addId(inputs.spending);
    const second = await addId(input({ code: "BB", accountNumber: "555555555" }));
    expect(heldBy(second)).toEqual([]);
  });

  it("follows a change of kind while the cycle is a draft", async () => {
    const { call, addId, heldBy } = await setup();
    const id = await addId(inputs.spending);
    await call("PUT", `/budget/accounts/${id}`, input({ kind: "penalty_savings" }));
    expect(heldBy(id)).toEqual(["PT"]);
  });

  it("leaves the categories of an approved cycle alone and moves the next draft", async () => {
    const { call, addId, record, heldBy } = await setup();
    const spending = await addId(inputs.spending);
    await addId(inputs.penalty_savings);
    record().cycle.state = "closing";
    await call("POST", "/budget/cycles/next-draft");
    const savings = await addId(inputs.savings);
    expect(heldBy(spending)).toContain("TK");
    expect(heldBy(savings)).toEqual([]);
    const next = record().nextDraft!.categories.filter((c) => c.bankAccountId === savings);
    expect(next.map((c) => c.shortCode).sort()).toEqual(["TK", "TL"]);
  });

  it("a next draft made later uses the savings account", async () => {
    const { call, addId, record } = await setup();
    await addId(inputs.spending);
    record().cycle.state = "closing";
    const savings = await addId(inputs.savings);
    await call("POST", "/budget/cycles/next-draft");
    const next = record().nextDraft!.categories.filter((c) => c.bankAccountId === savings);
    expect(next.map((c) => c.shortCode).sort()).toEqual(["TK", "TL"]);
  });
});

describe("locked changes after approval", () => {
  it.each([
    { state: "awaiting_funds" as const, change: { code: "ZZ" }, field: "code" },
    { state: "awaiting_funds" as const, change: { kind: "savings" }, field: "kind" },
    { state: "running" as const, change: { kind: "savings" }, field: "kind" },
  ])("$state refuses $change of a holding account", async ({ state, change, field }) => {
    const { call, addId, record } = await setup();
    const id = await addId(input());
    record().cycle.state = state;
    const res = await call("PUT", `/budget/accounts/${id}`, input(change));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({ code: "budget.account_locked", details: { field } });
  });
});

describe("delete, ownership and audit", () => {
  it("deletes an account that holds nothing", async () => {
    const { call, addId, list, record } = await setup();
    const first = await addId(inputs.spending);
    const second = await addId(input({ code: "BB", accountNumber: "555555555" }));
    const res = await call("DELETE", `/budget/accounts/${second}`);
    expect(DeleteBankAccountResponseSchema.parse(res.json())).toEqual({
      ok: true,
      data: { accountId: second },
    });
    expect((await list()).map((a) => a.id)).toEqual([first]);
    expect(record().audit.at(-1)).toMatchObject({
      action: "account_deleted",
      detail: { accountId: second },
    });
  });

  it("refuses to delete an account that holds categories", async () => {
    const { call, addId, list } = await setup();
    const id = await addId(inputs.spending);
    const res = await call("DELETE", `/budget/accounts/${id}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("budget.account_holds_categories");
    expect(await list()).toHaveLength(1);
  });

  it("refuses to delete an account that booked records point to", async () => {
    const { call, addId, record } = await setup();
    await addId(inputs.spending);
    const second = await addId(input({ code: "BB", accountNumber: "555555555" }));
    record().pendingLegs.push({
      receiptId: "r1",
      bankTransactionRef: "t1",
      bankAccountId: second,
      direction: "out",
      amountVnd: 1000,
      occurredAt: "2026-03-02T10:00:00Z",
      memo: "",
    });
    const res = await call("DELETE", `/budget/accounts/${second}`);
    expect(res.json().error.code).toBe("budget.account_in_use");
  });

  it("refuses another user's account id", async () => {
    const { app, call, addId, record } = await setup();
    const id = await addId(inputs.spending);
    await app.onOnboardingStepCompleted({
      id: "e2",
      type: "onboarding.step_completed",
      occurredAt: "2026-03-02T09:00:00Z",
      userId: "u2",
      schemaVersion: 1,
      payload: { step: "qa_templates", skipped: true },
    } as EventEnvelope);
    for (const method of ["PUT", "DELETE"] as const) {
      const body = method === "PUT" ? input() : undefined;
      const res = await call(method, `/budget/accounts/${id}`, body, "u2");
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe("budget.account_not_found");
    }
    expect(record().accounts).toHaveLength(1);
  });

  it("writes an audit record for every change, without the full number", async () => {
    const { call, addId, record } = await setup();
    const before = record().audit.length;
    const id = await addId(inputs.spending);
    await call("PUT", `/budget/accounts/${id}`, input({ accountNumber: "9876543210" }));
    await call("PUT", `/budget/accounts/${id}`, input({ accountNumber: "9876543210" }));
    const second = await addId(input({ code: "BB", accountNumber: "555555555" }));
    await call("DELETE", `/budget/accounts/${second}`);
    const added = record().audit.slice(before);
    expect(added.map((a) => a.action).filter((a) => a !== "category_account_changed")).toEqual([
      "account_added",
      "account_updated",
      "account_added",
      "account_deleted",
    ]);
    expect(added.filter((a) => a.action === "category_account_changed")).toHaveLength(10);
    const text = maskIds(JSON.stringify(added));
    for (const number of [NUMBER, "9876543210", "555555555"]) expect(text).not.toContain(number);
  });
});

describe("mistaken account after the cycle leaves draft (MW-393)", () => {
  async function withNextDraft() {
    const ctx = await setup();
    const spending = await ctx.addId(inputs.spending);
    ctx.record().cycle.state = "closing";
    await ctx.call("POST", "/budget/cycles/next-draft");
    const savings = await ctx.addId(inputs.savings);
    return { ...ctx, spending, savings };
  }

  it("deletes an account that holds only next-draft categories", async () => {
    const { call, record, spending, savings } = await withNextDraft();
    const res = await call("DELETE", `/budget/accounts/${savings}`);
    expect(res.statusCode, res.body).toBe(200);
    const held = record().nextDraft!.categories.map((c) => c.bankAccountId);
    expect(held).not.toContain(savings);
    expect(held).toContain(spending);
  });

  it("changes the kind of an account that holds only next-draft categories", async () => {
    const { call, record, savings, spending } = await withNextDraft();
    const res = await call(
      "PUT",
      `/budget/accounts/${savings}`,
      inputs.savings && input({ kind: "penalty_savings", code: "SV", accountNumber: undefined }),
    );
    expect(res.statusCode, res.body).toBe(200);
    const moved = record().nextDraft!.categories.filter((c) => ["TK", "TL"].includes(c.shortCode));
    expect(moved.map((c) => c.bankAccountId)).toEqual([spending, spending]);
  });

  it("refuses an unknown bank BIN with a named field error", async () => {
    const { call } = await setup();
    const res = await call("POST", "/budget/accounts", input({ bankBin: "123456" }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({
      code: "budget.account_invalid",
      details: { field: "bankBin" },
    });
  });

  it("refuses changing an account to an unknown bank BIN", async () => {
    const { call, addId } = await setup();
    const id = await addId(input());
    const res = await call("PUT", `/budget/accounts/${id}`, input({ bankBin: "123456" }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toEqual({ field: "bankBin" });
  });
});
