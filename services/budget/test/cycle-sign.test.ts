import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { BudgetSheetCycleSchema, SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import type { CheckedRuleTerms } from "../src/rule-terms-reader";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const START = new Date("2026-03-02T01:00:00Z");
/** After the four weeks of the sample cycle. */
const AFTER = new Date("2026-03-30T06:00:00Z");
const headers = { "x-user-id": "u1" };

const TERMS: CheckedRuleTerms = {
  tiers: SETTINGS["fault.thresholds"].default,
  weeklyCapVnd: 200_000,
  cleanStreakDays: 14,
  rewardAmountVnd: 200_000,
  unlock: { kind: "goal", amountVnd: 5_000_000 },
};

async function setup() {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => START,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: START.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const clock = { at: START };
  const published: EventEnvelope[] = [];
  const terms: { value: CheckedRuleTerms; down: boolean } = { value: TERMS, down: false };
  const fail = { type: "" };
  const app = await createApp(config, {
    store,
    now: () => clock.at,
    publish: (e) => {
      if (e.type === fail.type) throw new Error("bus down");
      published.push(e);
    },
    readRuleTerms: async () => {
      if (terms.down) throw new Error("identity down");
      return terms.value;
    },
  });
  const record = () => store.get("u1")!;
  const post = (url: string, payload?: object) =>
    app.inject({ method: "POST", url, headers, payload: payload ?? {} });
  const get = async (url: string) => (await app.inject({ method: "GET", url, headers })).json();
  const confirm = (except: string[] = []) => {
    for (const a of record().accounts) a.emailNotificationsConfirmed = !except.includes(a.id);
  };
  const begin = (cycleId: string) => post("/internal/cycle-sign/begin", { cycleId });
  const end = (cycleId: string, id: string | null) =>
    post("/internal/cycle-sign/end", {
      cycleId,
      contract: id ? { id, signedAt: clock.at.toISOString() } : null,
    });
  const sign = async (cycleId: string, id: string) => {
    const res = await begin(cycleId);
    expect(res.statusCode, res.body).toBe(200);
    await end(cycleId, id);
  };
  /** The first cycle is running and the next one is drafted. */
  const running = async () => {
    confirm();
    record().cycle.state = "running";
    record().cycle.openedAt = START.toISOString();
    record().openedAnnounced = true;
    expect((await post("/budget/cycles/next-draft")).statusCode).toBe(200);
    return record().nextDraft!;
  };
  const receipt = async (
    ref: string,
    hint: string,
    memo: string,
    amountVnd: number,
    direction: "in" | "out" = "in",
    counterparty: string | null = null,
  ) =>
    app.onReceiptParsed({
      id: `ev-${ref}`,
      type: "receipt.parsed",
      occurredAt: clock.at.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: {
        receiptId: `r-${ref}`,
        bankTransactionRef: ref,
        bankAccountHint: hint,
        direction,
        amountVnd,
        currency: "VND",
        counterparty,
        memo,
        occurredAt: clock.at.toISOString(),
        source: "email",
        fxProvisional: false,
      },
    } as unknown as EventEnvelope);
  const types = () => published.map((e) => e.type);
  return {
    app,
    store,
    record,
    clock,
    published,
    types,
    terms,
    fail,
    post,
    get,
    confirm,
    begin,
    end,
    sign,
    running,
    receipt,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

describe("the guard before a contract is stored", () => {
  it.each([
    [
      "a plan problem",
      (s: Setup) => void (s.record().plan!.totalVnd += 1),
      "categories_sum_mismatch",
    ],
    [
      "no penalty tier",
      (s: Setup) => void (s.terms.value = { ...TERMS, tiers: [] }),
      "penalty_tiers_missing",
    ],
    [
      "a zero weekly cap",
      (s: Setup) => void (s.terms.value = { ...TERMS, weeklyCapVnd: 0 }),
      "weekly_cap_zero",
    ],
  ])("refuses %s with the problems", async (_name, spoil, code) => {
    const s = await setup();
    s.confirm();
    spoil(s);
    const res = await s.begin(s.record().cycle.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("budget.plan_invalid");
    expect(res.json().error.details.problems.map((p: { code: string }) => p.code)).toContain(code);
    expect(s.record().signedContracts).toEqual([]);
    expect(s.record().signing).toBeUndefined();
  });

  it("refuses an unconfirmed bank account and names it", async () => {
    const s = await setup();
    const first = s.record().accounts[0]!.id;
    s.confirm([first]);
    const res = await s.begin(s.record().cycle.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: "budget.account_unconfirmed",
      details: { accountIds: [first] },
    });
    expect(s.record().signing).toBeUndefined();
  });

  it("refuses when the rule terms cannot be read", async () => {
    const s = await setup();
    s.confirm();
    s.terms.down = true;
    const res = await s.begin(s.record().cycle.id);
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("budget.terms_unavailable");
    expect(s.record().signing).toBeUndefined();
  });

  it("refuses a cycle the user does not have", async () => {
    const s = await setup();
    const res = await s.begin("nope");
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("budget.cycle_not_found");
  });

  it("locks the draft while the contract is being stored, until released or expired", async () => {
    const s = await setup();
    const next = await s.running();
    const total = () => s.post("/budget/sheet/cycle?cycle=next", { field: "totalVnd", value: 1 });
    expect((await s.begin(next.cycle.id)).statusCode).toBe(200);
    expect((await total()).statusCode).toBe(409);
    await s.end(next.cycle.id, null);
    expect(s.record().signing).toBeUndefined();
    expect((await s.begin(next.cycle.id)).statusCode).toBe(200);
    s.clock.at = new Date(START.getTime() + 10 * 60_000);
    expect((await total()).statusCode).toBe(200);
  });
});

describe("approval of a signed draft", () => {
  it("approves the first cycle at once", async () => {
    const s = await setup();
    s.confirm();
    await s.sign(s.record().cycle.id, "c1");
    expect(s.record().cycle).toMatchObject({ state: "awaiting_funds", commitmentId: "c1" });
    expect(s.types()).toContain("cycle.funds_requested");
  });

  it("approves on contract.signed alone, once", async () => {
    const s = await setup();
    s.confirm();
    const event = {
      id: "ev-c1",
      type: "contract.signed",
      occurredAt: START.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { contractId: "c1", cycleId: s.record().cycle.id, version: 1 },
    } as EventEnvelope;
    await s.app.onContractSigned(event);
    await s.app.onContractSigned(event);
    expect(s.record().cycle.state).toBe("awaiting_funds");
    expect(s.types().filter((t) => t === "cycle.funds_requested")).toHaveLength(1);
  });

  it("answers a later approve of the same contract without doing it again", async () => {
    const s = await setup();
    s.confirm();
    const cycleId = s.record().cycle.id;
    await s.sign(cycleId, "c1");
    const again = await s.post("/budget/cycles/approve", { cycleId, commitmentId: "c1" });
    expect(again.statusCode).toBe(200);
    expect(s.types().filter((t) => t === "cycle.funds_requested")).toHaveLength(1);
    const other = await s.post("/budget/cycles/approve", { cycleId, commitmentId: "c2" });
    expect(other.statusCode).toBe(409);
  });

  it("approves a next draft signed during the running cycle when that cycle closes", async () => {
    const s = await setup();
    const next = await s.running();
    await s.sign(next.cycle.id, "c2");
    await s.app.runDueCycleCloses(START);
    expect(s.record().cycle.state).toBe("running");
    expect(s.record().nextDraft?.cycle.id).toBe(next.cycle.id);

    s.clock.at = AFTER;
    await s.app.runDueCycleCloses(AFTER);
    expect(s.record().cycle).toMatchObject({
      id: next.cycle.id,
      state: "awaiting_funds",
      commitmentId: "c2",
    });
    expect(s.types().indexOf("cycle.closed")).toBeLessThan(
      s.types().indexOf("cycle.funds_requested"),
    );
  });

  it("retries at the next run once an account is confirmed again", async () => {
    const s = await setup();
    const next = await s.running();
    await s.sign(next.cycle.id, "c2");
    const first = s.record().accounts[0]!.id;
    s.confirm([first]);
    s.clock.at = AFTER;
    await s.app.runDueCycleCloses(AFTER);
    expect(s.record().cycle.state).toBe("closed");
    s.confirm();
    await s.app.runDueCycleCloses(AFTER);
    expect(s.record().cycle).toMatchObject({ id: next.cycle.id, state: "awaiting_funds" });
  });

  it("leaves an unsigned next draft alone at the close", async () => {
    const s = await setup();
    await s.running();
    s.clock.at = AFTER;
    await s.app.runDueCycleCloses(AFTER);
    expect(s.record().cycle.state).toBe("closed");
    expect(s.record().nextDraft).toBeDefined();
  });
});

describe("a signed draft", () => {
  async function signed() {
    const s = await setup();
    const next = await s.running();
    await s.sign(next.cycle.id, "c2");
    return { ...s, next };
  }

  it("is reported as signed", async () => {
    const s = await signed();
    const { data } = await s.get("/budget/sheet?cycle=next");
    expect(BudgetSheetCycleSchema.parse(data.cycle).signedAt).toBe(START.toISOString());
    expect((await s.get("/budget/sheet")).data.cycle.signedAt).toBeUndefined();
    const amount = data.tabs.categories[0].cells.find(
      (c: { field: string }) => c.field === "cycleLimitVnd",
    );
    expect(amount.editable).toBe(false);
  });

  it.each([
    ["cycle", { field: "totalVnd", value: 9_000_000 }],
    ["cycle", { field: "weekSplit", value: "manual" }],
    ["categories", { action: "add" }],
  ])("refuses a %s write %o", async (route, body) => {
    const s = await signed();
    const before = structuredClone(s.record().nextDraft);
    const res = await s.post(`/budget/sheet/${route}?cycle=next`, body);
    expect(res.statusCode).toBe(409);
    expect(s.record().nextDraft).toEqual(before);
  });

  it.each([
    ["cycleLimitVnd", 1],
    ["shortCode", "ZZ"],
    ["priority", "need"],
  ])("refuses to change a category's %s", async (field, value) => {
    const s = await signed();
    const entityId = s.record().nextDraft!.categories[0]!.id;
    const before = structuredClone(s.record().nextDraft);
    const res = await s.post("/budget/sheet/categories?cycle=next", {
      action: "set",
      entityId,
      field,
      value,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details.offer).toBeUndefined();
    expect(s.record().nextDraft).toEqual(before);
  });

  it("refuses a category amount from the cell route, and keeps names editable", async () => {
    const s = await signed();
    const entityId = s.record().nextDraft!.categories[0]!.id;
    const cell = async (field: string, value: unknown) =>
      (
        await s.post("/budget/sheet/cells?cycle=next", {
          sheet: "budget",
          tab: "categories",
          cellRef: "A1",
          entityId,
          field,
          value,
        })
      ).json().data;
    expect(await cell("cycleLimitVnd", 1)).toMatchObject({
      status: "rejected",
      reason: "locked_cell",
    });
    expect((await cell("name", "Renamed")).status).toBe("applied");
  });

  it("keeps accounts editable, but not the funding code, placement or existence", async () => {
    const s = await signed();
    const held = s.record().nextDraft!.categories[0]!.bankAccountId;
    const account = s.record().accounts.find((a) => a.id === held)!;
    const input = {
      name: "Renamed",
      code: account.code,
      kind: account.kind,
      bankBin: account.bankBin,
      holderName: account.holderName,
      mailSender: account.mailSender,
      mailSubjectKeyword: account.mailSubjectKeyword,
    };
    const at = START;
    expect((await s.store.updateAccount("u1", held, input, at)).ok).toBe(true);
    expect(await s.store.updateAccount("u1", held, { ...input, code: "ZZ" }, at)).toMatchObject({
      ok: false,
      error: "account_locked",
    });
    const kind = account.kind === "savings" ? "spending" : "savings";
    expect(await s.store.updateAccount("u1", held, { ...input, kind }, at)).toMatchObject({
      ok: false,
      error: "account_locked",
    });
    expect(await s.store.deleteAccount("u1", held, at)).toMatchObject({ ok: false });
  });

  it("does not move signed categories when an account is added", async () => {
    const s = await setup();
    const next = await s.running();
    next.categories[0]!.draftAccountKind = "savings";
    await s.sign(next.cycle.id, "c2");
    const before = structuredClone(s.record().nextDraft!.categories);
    const added = await s.store.addAccount(
      "u1",
      {
        id: "new",
        name: "New",
        code: "NW",
        kind: "savings",
        bankBin: "970436",
        accountNumber: "1234567890",
        holderName: "A",
        mailSender: "a@example.test",
        mailSubjectKeyword: "x",
      },
      START,
    );
    expect(added.ok).toBe(true);
    expect(s.record().nextDraft!.categories).toEqual(before);
  });
});

describe("funding a signed next cycle early (Q-CB)", () => {
  async function funded(part: "all" | "one") {
    const s = await setup();
    const next = await s.running();
    const unsigned = await s.get("/budget/funding?cycle=next");
    expect(unsigned.data.accounts.every((a: { qrPayload?: string }) => !a.qrPayload)).toBe(true);
    await s.sign(next.cycle.id, "c2");
    const list = (await s.get("/budget/funding?cycle=next")).data.accounts as {
      bankAccountId: string;
      code: string;
      requiredVnd: number;
      memo: string;
      qrPayload?: string;
    }[];
    for (const row of list) expect(Boolean(row.qrPayload)).toBe(row.requiredVnd > 0);
    const owed = list.filter((r) => r.requiredVnd > 0);
    const before = (await s.get("/budget/overview")).data;
    const paid = part === "all" ? owed : owed.slice(0, 1);
    for (const [i, row] of paid.entries()) {
      await s.receipt(`F${i}`, row.code, row.memo, row.requiredVnd);
    }
    return { ...s, next, owed, paid, before };
  }

  it("holds the money for the next cycle without touching the running one", async () => {
    const s = await funded("all");
    const after = (await s.get("/budget/overview")).data;
    expect(after).toEqual(s.before);
    expect(s.record().transactions).toEqual([]);
    expect(s.record().incomePool).toEqual([]);
    expect(s.record().pendingLegs).toEqual([]);
    expect(s.record().fundings.map((f) => f.cycleId)).toEqual(s.paid.map(() => s.next.cycle.id));
    const list = (await s.get("/budget/funding?cycle=next")).data.accounts;
    expect(list.every((a: { funded: boolean }) => a.funded)).toBe(true);
  });

  it("opens the next cycle at the close when every account was funded", async () => {
    const s = await funded("all");
    s.clock.at = AFTER;
    await s.app.runDueCycleCloses(AFTER);
    expect(s.record().cycle).toMatchObject({ id: s.next.cycle.id, state: "running" });
    expect(s.types().filter((t) => t === "cycle.opened")).toHaveLength(1);
    await s.app.runDueCycleCloses(AFTER);
    expect(s.types().filter((t) => t === "cycle.opened")).toHaveLength(1);
  });

  it("waits for the rest when only part was funded", async () => {
    const s = await funded("one");
    s.clock.at = AFTER;
    await s.app.runDueCycleCloses(AFTER);
    expect(s.record().cycle.state).toBe("awaiting_funds");
    for (const [i, row] of s.owed.slice(1).entries()) {
      await s.receipt(`L${i}`, row.code, row.memo, row.requiredVnd);
    }
    expect(s.record().cycle.state).toBe("running");
  });

  it.each(["before", "after"] as const)(
    "does not count the sending leg as spending, arriving %s the money",
    async (order) => {
      const s = await setup();
      const next = await s.running();
      await s.sign(next.cycle.id, "c2");
      const list = (await s.get("/budget/funding?cycle=next")).data.accounts as {
        code: string;
        requiredVnd: number;
        memo: string;
      }[];
      const target = list.filter((r) => r.requiredVnd > 0).at(-1)!;
      const source = s.record().accounts.find((a) => a.code !== target.code)!;
      const before = (await s.get("/budget/overview")).data;
      const out = () => s.receipt("OUT", source.code, target.memo, target.requiredVnd, "out");
      const into = () => s.receipt("IN", target.code, target.memo, target.requiredVnd);
      for (const send of order === "before" ? [out, into] : [into, out]) await send();
      expect((await s.get("/budget/overview")).data).toEqual(before);
      expect(s.record().transactions).toEqual([]);
      expect(s.record().pendingLegs).toEqual([]);
      expect(s.record().fundings).toHaveLength(1);
      expect(s.record().fundings[0]).toMatchObject({ sourceLegRef: "OUT" });
    },
  );
});

describe("a next-cycle code that arrived before the signature and is delivered again", () => {
  async function unsigned() {
    const s = await setup();
    const next = await s.running();
    const target = s.record().accounts.find((a) => a.id === next.categories[0]!.bankAccountId)!;
    const source = s.record().accounts.find((a) => a.id !== target.id)!;
    const memo = `MW-F-C02-${target.code}`;
    const into = () => s.receipt("IN", target.code, memo, 100_000);
    const out = () => s.receipt("OUT", source.code, memo, 100_000, "out");
    return { ...s, next, into, out };
  }

  it("counts a booked transfer once and publishes what is still owed", async () => {
    const s = await unsigned();
    await s.out();
    s.fail.type = "txn.recorded";
    await expect(s.into()).rejects.toThrow("bus down");
    expect(s.record().transactions).toHaveLength(2);
    await s.sign(s.next.cycle.id, "c2");
    s.fail.type = "";
    await s.into();
    expect(s.record().fundings.map((f) => f.bankTransactionRef)).toEqual(["IN"]);
    expect(s.record().transactions).toHaveLength(2);
    expect(s.record().transactions.every((t) => t.announced)).toBe(true);
    expect(s.types().filter((t) => t === "txn.recorded")).toHaveLength(2);
  });

  it("takes a held leg over, so it cannot pair again", async () => {
    const s = await unsigned();
    await s.into();
    expect(s.record().pendingLegs.map((l) => l.bankTransactionRef)).toEqual(["IN"]);
    await s.sign(s.next.cycle.id, "c2");
    await s.into();
    expect(s.record().fundings.map((f) => f.bankTransactionRef)).toEqual(["IN"]);
    expect(s.record().pendingLegs).toEqual([]);
    await s.out();
    expect(s.record().transactions).toEqual([]);
    expect(s.record().pendingLegs).toEqual([]);
    expect(s.record().fundings[0]).toMatchObject({ sourceLegRef: "OUT" });
  });
});

describe("money that arrived before the signature (#1340)", () => {
  const AMOUNT = 100_000;

  async function early() {
    const s = await setup();
    const next = await s.running();
    const target = s.record().accounts.find((a) => a.id === next.categories[0]!.bankAccountId)!;
    const source = s.record().accounts.find((a) => a.id !== target.id)!;
    const memo = `MW-F-C02-${target.code}`;
    const into = (ref = "IN") => s.receipt(ref, target.code, memo, AMOUNT);
    const out = (ref = "OUT", note = memo) => s.receipt(ref, source.code, note, AMOUNT, "out");
    const overview = async () => (await s.get("/budget/overview")).data;
    const funded = () => s.record().audit.filter((a) => a.action === "account_funded");
    return { ...s, next, target, source, memo, into, out, overview, funded };
  }
  type Early = Awaited<ReturnType<typeof early>>;

  const ARRIVALS: {
    name: string;
    arrive: (s: Early) => Promise<void>;
    booked: number;
    sourceLegRef?: string;
  }[] = [
    { name: "held as a leg", arrive: async (s) => s.into(), booked: 0 },
    {
      name: "held, then delivered twice",
      arrive: async (s) => {
        await s.into();
        await s.into();
      },
      booked: 0,
    },
    {
      name: "booked as a transfer, sending leg first",
      arrive: async (s) => {
        await s.out();
        await s.into();
      },
      booked: 2,
      sourceLegRef: "OUT",
    },
    {
      name: "booked as a transfer, money first",
      arrive: async (s) => {
        await s.into();
        await s.out();
      },
      booked: 2,
      sourceLegRef: "OUT",
    },
    {
      name: "kept while the running cycle is closing",
      arrive: async (s) => {
        s.record().cycle.state = "closing";
        await s.into();
        expect(s.record().heldReceipts).toHaveLength(1);
      },
      booked: 0,
    },
    {
      name: "sending leg held, money kept while the running cycle is closing",
      arrive: async (s) => {
        await s.out();
        s.record().cycle.state = "closing";
        await s.into();
      },
      booked: 0,
      sourceLegRef: "OUT",
    },
  ];

  it.each(ARRIVALS)("counts once when the cycle is signed: $name", async (c) => {
    const s = await early();
    await c.arrive(s);
    const before = await s.overview();
    const transactions = structuredClone(s.record().transactions);
    expect(transactions).toHaveLength(c.booked);
    expect(s.record().fundings).toEqual([]);

    await s.sign(s.next.cycle.id, "c2");
    expect(s.record().fundings).toHaveLength(1);
    const after = await s.overview();
    // A repeated end call, a repeated run and a redelivery change nothing.
    await s.end(s.next.cycle.id, "c2");
    await s.app.runDueCycleCloses(s.clock.at);
    await s.into();

    expect(s.record().fundings).toHaveLength(1);
    expect(s.record().fundings[0]).toMatchObject({
      bankTransactionRef: "IN",
      cycleId: s.next.cycle.id,
      bankAccountId: s.target.id,
      amountVnd: AMOUNT,
      fundingCode: s.memo,
    });
    expect(s.record().fundings[0]!.sourceLegRef).toBe(c.sourceLegRef);
    expect(s.record().transactions).toEqual(transactions);
    expect(s.record().pendingLegs).toEqual([]);
    expect(s.funded()).toHaveLength(1);
    const booked = transactions.find((t) => t.bankTransactionRef === "IN");
    expect(s.funded()[0]!.detail.bookedTransactionId).toBe(booked?.id);

    expect(after.categories).toEqual(before.categories);
    expect(after.transactions).toEqual(before.transactions);
    expect(after).toMatchObject({
      cycleSpentVnd: before.cycleSpentVnd,
      cycleInVnd: before.cycleInVnd,
    });
    expect(s.record().overspends).toEqual([]);
    expect(s.record().penaltyDebts).toEqual([]);
  });

  it("counts when the signature is learned from the event alone", async () => {
    const s = await early();
    await s.into();
    await s.app.onContractSigned({
      id: "signed",
      type: "contract.signed",
      occurredAt: s.clock.at.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { contractId: "c2", cycleId: s.next.cycle.id },
    } as unknown as EventEnvelope);
    expect(s.record().fundings.map((f) => f.bankTransactionRef)).toEqual(["IN"]);
  });

  it("is picked up by a later run when the signing call did not finish", async () => {
    const s = await early();
    await s.into();
    await s.store.recordSignedContract("u1", "c2", s.next.cycle.id, s.clock.at.toISOString());
    await s.app.runDueCycleCloses(s.clock.at);
    expect(s.record().fundings.map((f) => f.bankTransactionRef)).toEqual(["IN"]);
  });

  it("leaves a second sending payment of the same amount out of the funding", async () => {
    const s = await early();
    await s.out();
    await s.into();
    await s.sign(s.next.cycle.id, "c2");
    await s.out("OTHER", "rent");
    expect(s.record().fundings[0]!.sourceLegRef).toBe("OUT");
    expect(s.record().pendingLegs.map((l) => l.bankTransactionRef)).toEqual(["OTHER"]);
  });

  it("opens the next cycle with it once, after the close", async () => {
    const s = await early();
    const owed = (await s.get("/budget/funding?cycle=next")).data.accounts.filter(
      (a: { requiredVnd: number }) => a.requiredVnd > 0,
    ) as { code: string; requiredVnd: number; memo: string }[];
    for (const [i, row] of owed.entries()) {
      await s.receipt(`E${i}`, row.code, row.memo, row.requiredVnd);
    }
    await s.sign(s.next.cycle.id, "c2");
    s.clock.at = AFTER;
    await s.app.runDueCycleCloses(AFTER);
    await s.app.runDueCycleCloses(AFTER);
    expect(s.record().cycle).toMatchObject({ id: s.next.cycle.id, state: "running" });
    expect(s.types().filter((t) => t === "cycle.opened")).toHaveLength(1);
    expect(s.record().fundings).toHaveLength(owed.length);
    expect((await s.overview()).cycleInVnd).toBe(owed.reduce((sum, r) => sum + r.requiredVnd, 0));
  });

  it("is not taken as a refund of the running cycle", async () => {
    const s = await early();
    const category = s.record().categories[0]!;
    const paying = s.record().accounts.find((a) => a.id === category.bankAccountId)!;
    await s.receipt("BUY", paying.code, category.shortCode, AMOUNT, "out", "SHOP");
    const before = await s.overview();
    await s.receipt("IN", s.target.code, s.memo, AMOUNT, "in", "SHOP");
    expect((await s.overview()).categories).toEqual(before.categories);
    expect(s.record().transactions.map((t) => t.bankTransactionRef)).toEqual(["BUY"]);
    await s.sign(s.next.cycle.id, "c2");
    expect(s.record().fundings.map((f) => f.bankTransactionRef)).toEqual(["IN"]);
  });

  it.each([
    ["another cycle's code", "MW-F-C09-", AMOUNT, "in"],
    ["no code", "salary ", AMOUNT, "in"],
    ["money going out", "MW-F-C02-", AMOUNT, "out"],
  ] as const)("does not count %s", async (_name, prefix, amount, direction) => {
    const s = await early();
    await s.receipt("X", s.target.code, `${prefix}${s.target.code}`, amount, direction);
    await s.sign(s.next.cycle.id, "c2");
    expect(s.record().fundings).toEqual([]);
  });

  it("counts for a first cycle signed after the money arrived", async () => {
    const s = await setup();
    s.confirm();
    const cycleId = s.record().cycle.id;
    const { accounts, categories } = s.record();
    const owed = accounts.flatMap((account) => {
      const requiredVnd = categories
        .filter((c) => c.bankAccountId === account.id)
        .reduce((sum, c) => sum + c.cycleLimitVnd, 0);
      const memo = `MW-F-C01-${account.code}`;
      return requiredVnd > 0 ? [{ code: account.code, requiredVnd, memo }] : [];
    });
    for (const [i, row] of owed.entries()) {
      await s.receipt(`E${i}`, row.code, row.memo, row.requiredVnd);
    }
    await s.sign(cycleId, "c1");
    expect(s.record().cycle.state).toBe("running");
    expect(s.record().fundings).toHaveLength(owed.length);
  });
});
