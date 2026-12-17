import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { DebtListResponseSchema, DebtResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createWeekClosedHandler } from "../src/overspend";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");
const WEEK_END = Date.parse("2026-03-09T00:00:00Z");
const headers = { "x-user-id": "u1" };

async function setup() {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = store.get("u1")!;
  record.cycle.state = "running";
  const published: EventEnvelope[] = [];
  const fail = { publish: false };
  const publish = (e: EventEnvelope) => {
    if (fail.publish) throw new Error("bus down");
    published.push(e);
  };
  const clock = { now: NOW };
  const app = await createApp(config, { store, now: () => clock.now, publish });
  const byCode = (code: string) => record.categories.find((c) => c.shortCode === code)!;

  async function add(body: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: "POST",
      url: "/budget/debts",
      headers,
      payload: {
        kind: "receivable",
        person: "Minh",
        amountVnd: 500_000,
        dueAt: null,
        fundingCategoryId: null,
        ...body,
      },
    });
    expect(res.statusCode).toBe(201);
    return DebtResponseSchema.parse(res.json()).ok ? record.debts.at(-1)! : undefined!;
  }
  const act = (id: string, action: "write-off" | "paid", as: Record<string, string> = headers) =>
    app.inject({ method: "POST", url: `/budget/debts/${id}/${action}`, headers: as });
  const ofType = (type: string) => published.filter((e) => e.type === type);
  return { app, store, record, published, fail, clock, publish, byCode, add, act, ofType };
}

describe("writing off a receivable (MW-375)", () => {
  const cases = [
    {
      name: "open, with a funding category",
      funding: "GT",
      settled: 0,
      booked: "GT",
      vnd: 500_000,
    },
    { name: "partly paid", funding: "GT", settled: 200_000, booked: "GT", vnd: 300_000 },
    { name: "no funding category", funding: null, settled: 0, booked: "DP", vnd: 500_000 },
    { name: "one VND left", funding: null, settled: 499_999, booked: "DP", vnd: 1 },
  ];
  it.each(cases)("$name", async ({ funding, settled, booked, vnd }) => {
    const s = await setup();
    const debt = await s.add({ fundingCategoryId: funding ? s.byCode(funding).id : null });
    debt.settledVnd = settled;
    if (settled > 0) debt.state = "partially_settled";

    const res = await s.act(debt.id, "write-off");

    expect(res.statusCode).toBe(200);
    expect(DebtResponseSchema.parse(res.json())).toMatchObject({
      ok: true,
      data: { id: debt.id, state: "written_off", settledVnd: settled },
    });
    const txns = s.record.transactions.filter((t) => t.receiptId === `debt:${debt.id}`);
    expect(txns).toHaveLength(1);
    expect(txns[0]).toMatchObject({
      amountVnd: vnd,
      direction: "out",
      categoryId: s.byCode(booked).id,
      occurredAt: NOW.toISOString(),
    });
    expect(s.ofType("debt.written_off").map((e) => e.payload)).toEqual([
      { debtId: debt.id, amountVnd: vnd, bookedToCategoryId: s.byCode(booked).id },
    ]);
    expect(s.ofType("txn.recorded")).toHaveLength(1);
    expect(s.record.audit.filter((a) => a.action === "debt_written_off")).toHaveLength(1);
  });

  it("without a funding category or contingency fund it uses the first want category", async () => {
    const s = await setup();
    s.record.categories.splice(s.record.categories.indexOf(s.byCode("DP")), 1);
    const debt = await s.add();
    expect((await s.act(debt.id, "write-off")).statusCode).toBe(200);
    const first = s.record.categories
      .filter((c) => c.priority === "want")
      .sort((a, b) => a.wantOrder! - b.wantOrder!)[0]!;
    expect(s.record.transactions.at(-1)!.categoryId).toBe(first.id);
  });

  it("is refused when there is no category to book to", async () => {
    const s = await setup();
    const debt = await s.add();
    s.record.categories.splice(0);
    const res = await s.act(debt.id, "write-off");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ ok: false, error: { code: "budget.debt_no_category" } });
    expect(debt.state).toBe("open");
    expect(s.record.transactions).toHaveLength(0);
  });

  it("is refused when the cycle is not running", async () => {
    const s = await setup();
    const debt = await s.add();
    s.record.cycle.state = "closing";
    const res = await s.act(debt.id, "write-off");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ ok: false, error: { code: "budget.cycle_not_running" } });
    expect(debt.state).toBe("open");
    expect(s.record.transactions).toHaveLength(0);
  });

  it("a failed publish keeps the write-off and is retried without booking twice", async () => {
    const s = await setup();
    const debt = await s.add();
    s.fail.publish = true;
    expect((await s.act(debt.id, "write-off")).statusCode).toBe(200);
    expect(s.ofType("debt.written_off")).toHaveLength(0);
    s.fail.publish = false;
    await s.app.runOwedEventRetry(NOW);
    await s.app.runOwedEventRetry(NOW);
    expect(s.ofType("debt.written_off")).toHaveLength(1);
    expect(s.ofType("txn.recorded")).toHaveLength(1);
    expect(s.record.transactions).toHaveLength(1);
  });
});

describe("marking a payable as paid (MW-375)", () => {
  const cases = [
    { name: "open", settled: 0 },
    { name: "partly paid", settled: 200_000 },
  ];
  it.each(cases)("$name: settled, and nothing is booked", async ({ settled }) => {
    const s = await setup();
    const debt = await s.add({ kind: "payable", person: "Lan" });
    debt.settledVnd = settled;
    if (settled > 0) debt.state = "partially_settled";

    const res = await s.act(debt.id, "paid");

    expect(res.statusCode).toBe(200);
    expect(DebtResponseSchema.parse(res.json())).toMatchObject({
      ok: true,
      data: { id: debt.id, state: "settled", settledVnd: 500_000 },
    });
    expect(s.record.transactions).toHaveLength(0);
    const audit = s.record.audit.filter((a) => a.action === "debt_settled");
    expect(audit.map((a) => a.detail)).toEqual([{ debtId: debt.id, amountVnd: 500_000 - settled }]);
  });
});

describe("refusals change nothing (MW-375)", () => {
  type Case = {
    name: string;
    kind: "receivable" | "payable";
    action: "write-off" | "paid";
    state?: "settled" | "written_off";
    unknownId?: boolean;
    user?: string;
    status: number;
    code: string;
  };
  const notFound = { status: 404, code: "budget.debt_not_found" };
  const closed = { status: 409, code: "budget.debt_closed" };
  const wrongKind = { status: 409, code: "budget.debt_wrong_kind" };
  const cases: Case[] = [
    { name: "unknown id", kind: "receivable", action: "write-off", unknownId: true, ...notFound },
    { name: "unknown id", kind: "payable", action: "paid", unknownId: true, ...notFound },
    { name: "another user", kind: "receivable", action: "write-off", user: "u2", ...notFound },
    { name: "another user", kind: "payable", action: "paid", user: "u2", ...notFound },
    { name: "settled", kind: "receivable", action: "write-off", state: "settled", ...closed },
    {
      name: "written off",
      kind: "receivable",
      action: "write-off",
      state: "written_off",
      ...closed,
    },
    { name: "settled", kind: "payable", action: "paid", state: "settled", ...closed },
    { name: "written off", kind: "payable", action: "paid", state: "written_off", ...closed },
    { name: "a payable", kind: "payable", action: "write-off", ...wrongKind },
    { name: "a receivable", kind: "receivable", action: "paid", ...wrongKind },
  ];
  it.each(cases)("$action: $name", async (row) => {
    const s = await setup();
    const debt = await s.add({ kind: row.kind });
    if (row.state) debt.state = row.state;
    const before = JSON.stringify(s.record);
    const events = s.published.length;

    const res = await s.act(row.unknownId ? "nope" : debt.id, row.action, {
      "x-user-id": row.user ?? "u1",
    });

    expect(res.statusCode).toBe(row.status);
    expect(DebtResponseSchema.parse(res.json())).toEqual({ ok: false, error: { code: row.code } });
    expect(JSON.stringify(s.record)).toBe(before);
    expect(s.published).toHaveLength(events);
  });

  it.each(["write-off", "paid"] as const)("%s needs a user", async (action) => {
    const s = await setup();
    const res = await s.act("x", action, {});
    expect(res.statusCode).toBe(401);
  });
});

describe("a debt without a due date (MW-375)", () => {
  it("is listed with dueAt null and announced with dueAt null", async () => {
    const s = await setup();
    await s.add();
    const res = await s.app.inject({ method: "GET", url: "/budget/debts", headers });
    const list = DebtListResponseSchema.parse(res.json());
    expect(list.ok && list.data.debts.map((d) => d.dueAt)).toEqual([null]);
    expect(s.ofType("debt.opened")[0]!.payload).toMatchObject({ dueAt: null });
  });

  // Opened 2026-03-05 10:00; the default period of N days makes it due N days later, and the
  // write-off follows N days after that.
  const cases = [
    { name: "one ms before the end", days: 2, at: "2026-03-09T10:00:00.000Z", off: false },
    { name: "one ms after the end", days: 2, at: "2026-03-09T10:00:00.001Z", off: true },
    { name: "a longer period", days: 7, at: "2026-03-09T10:00:00.001Z", off: false },
  ];
  it.each(cases)("write-off prompt, $name", async ({ days, at, off }) => {
    const s = await setup();
    const debt = await s.add();
    s.clock.now = new Date(at);
    await createWeekClosedHandler({
      store: s.store,
      now: () => s.clock.now,
      publish: s.publish,
      readSettings: async () => ({ "debt.receivable_write_off_prompt_days": days }),
    })({
      id: "wc-1",
      type: "week.closed",
      occurredAt: new Date(WEEK_END).toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { firstDay: "2026-03-02", weekIndexInCycle: 1 },
    } as unknown as EventEnvelope);
    expect(debt.state).toBe(off ? "written_off" : "open");
  });
});
