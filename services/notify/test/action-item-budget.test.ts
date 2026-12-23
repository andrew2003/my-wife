import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ActionItemsResponseSchema,
  EVENT_SCHEMA_VERSION,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createActionItemService } from "../src/action-items/action-item-service";
import type { TelegramBotService } from "../src/channels/telegram-bots";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "u1";
const NOW = "2026-11-02T01:00:00.000Z";
const AT = "2026-11-01T02:00:00.000Z";

const transaction = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  receiptId: null,
  bankAccountId: "a1",
  direction: "out",
  amountVnd: 70_000,
  occurredAt: AT,
  memo: "",
  counterparty: null,
  transactionType: "foreign_card",
  reconciliationResult: "matched",
  categoryId: null,
  plannedItemId: null,
  cycleId: "c1",
  weekIndex: 1,
  linkedTransactionId: null,
  adjustmentOf: null,
  ...over,
});

const unknownExpense = (id: string) => ({
  id,
  kind: "unknown_receipt",
  subjectRef: `receipt:r-${id}`,
  expense: { amountVnd: 40_000, occurredAt: AT, memo: "", offeredCategoryIds: ["food"] },
});

const gap = (id: string) => ({
  id,
  kind: "missing_receipt",
  subjectRef: "account:a1",
  missingReceipt: {
    bankAccountId: "a1",
    gapVnd: 15_000,
    takenAt: AT,
    suggestedCategoryId: null,
  },
});

const confirmation = (id: string) => ({
  id,
  kind: "needs_confirmation",
  subjectRef: `receipt:r-${id}`,
  receipt: {
    receiptId: `r-${id}`,
    reason: "new_layout",
    direction: "out",
    amountVnd: 90_000,
    occurredAt: AT,
    memo: "",
    shortCode: null,
  },
});

const account = (bankAccountId: string, requiredVnd: number, funded: boolean) => ({
  bankAccountId,
  name: `Bank ${bankAccountId}`,
  code: "VCB",
  requiredVnd,
  memo: "FUND",
  funded,
});

function setup() {
  const state = {
    cycleState: "running",
    anomalies: [] as unknown[],
    transactions: [] as unknown[],
    accounts: [] as ReturnType<typeof account>[],
    noCycle: false,
    down: false,
    fundingDown: false,
    receiptsUnread: false,
    calls: [] as { url: string; userId: string | null }[],
    digests: [] as string[][],
  };
  const cycle = () => ({
    id: "c1",
    sequence: 1,
    weeks: 4,
    firstDay: "2026-11-02",
    state: state.cycleState,
    openedAt: null,
    closedAt: null,
    commitmentId: null,
  });
  const overview = () => ({
    cycle: cycle(),
    weekIndex: 1,
    cycleTotalVnd: 0,
    weekLimitVnd: 0,
    weekSpentVnd: 0,
    cycleSpentVnd: 0,
    cycleRemainingVnd: 0,
    todaySpentVnd: 0,
    todayInVnd: 0,
    weekInVnd: 0,
    cycleInVnd: 0,
    bankAccounts: [],
    categories: [],
    transactions: state.transactions,
    anomalies: state.anomalies,
  });
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "budget") {
      state.calls.push({
        url: url.pathname + url.search,
        userId: new Headers(init?.headers).get("x-user-id"),
      });
      if (state.down) return new Response("{}", { status: 503 });
      if (url.pathname === "/budget/funding") {
        if (state.fundingDown) return new Response("{}", { status: 503 });
        return Response.json({ ok: true, data: { cycle: cycle(), accounts: state.accounts } });
      }
      if (state.noCycle) {
        return Response.json(
          { ok: false, error: { code: "budget.cycle_not_found" } },
          { status: 404 },
        );
      }
      return Response.json(
        { ok: true, data: overview() },
        state.receiptsUnread ? { headers: { "x-receipt-state": "unavailable" } } : {},
      );
    }
    if (url.pathname === "/penalties") {
      return Response.json({ ok: true, data: { penalties: [], suspendedTotalVnd: 0 } });
    }
    return Response.json({ ok: true, data: { faults: [], nextCursor: null } });
  }) as typeof fetch;
  const actionItems = createActionItemService({
    now: () => new Date(NOW),
    settings: { get: async () => ({ timeZone: "Asia/Ho_Chi_Minh" }) },
    sendDigest: async (_userId, items) => void state.digests.push(items.map((i) => i.ref)),
  });
  const bots = {
    linkedChatId: async () => "chat-1",
    deliver: async () => true,
    channelFor: async () => undefined,
    onLinkedUpdate: () => {},
  } as unknown as TelegramBotService;
  const create = (chat = false) =>
    createApp(config, {
      actionItems,
      now: () => new Date(NOW),
      dispatchSettings: { get: async () => ({ timeZone: "Asia/Ho_Chi_Minh" }) },
      collectActionItems: {
        rulesUrl: () => "http://rules",
        budgetUrl: () => "http://budget",
        fetch: fetchFake,
        deadlineMs: 200,
      },
      ...(chat ? { telegramBots: bots } : {}),
    });
  return { state, actionItems, create };
}

async function todo(app: Awaited<ReturnType<typeof createApp>>) {
  const res = await app.inject({ url: "/action-items", headers: { "x-user-id": USER } });
  const body = ActionItemsResponseSchema.parse(res.json());
  if (!body.ok) throw new Error(body.error.code);
  return body.data.items;
}

describe("transaction_unassigned", () => {
  it("lists an unknown expense until it has a category", async () => {
    const { state, create } = setup();
    const app = await create();
    state.anomalies = [unknownExpense("n1")];
    expect(await todo(app)).toMatchObject([
      {
        kind: "transaction_unassigned",
        ownerService: "budget",
        ref: "n1",
        title: { key: "budget.action.transaction_unassigned", params: { amountVnd: 40_000 } },
        openedAt: AT,
        link: "/anomalies",
        urgent: true,
      },
    ]);
    expect(state.calls.every((c) => c.userId === USER)).toBe(true);
    state.anomalies = [];
    expect(await todo(app)).toEqual([]);
  });

  it("lists cash and card payments of this cycle that still have no category", async () => {
    const { state, create } = setup();
    const app = await create();
    state.transactions = [
      transaction("t1"),
      transaction("t2", { transactionType: "cash_withdrawal" }),
      transaction("t3", { categoryId: "food" }),
      transaction("t4", { direction: "in" }),
      transaction("t5", { transactionType: "third_party_payment" }),
      transaction("t6", { cycleId: "c0" }),
    ];
    const items = await todo(app);
    expect(items.map((i) => i.ref)).toEqual(["t1", "t2"]);
    // Their category is asked as a question; the anomaly list does not show them.
    expect(items.map((i) => i.link)).toEqual(["/inbox", "/inbox"]);
    expect(items.map((i) => i.openedAt)).toEqual([AT, AT]);
    state.transactions = [transaction("t1", { categoryId: "food" })];
    expect(await todo(app)).toEqual([]);
  });

  it.each(["anomaly:n1", "transaction:t1"])(
    "is not repeated by the digest once the question about %s reached the chat",
    async (subjectRef) => {
      const { state, actionItems, create } = setup();
      const app = await create(true);
      state.anomalies = [unknownExpense("n1")];
      state.transactions = [transaction("t1")];
      await app.onAsk({
        id: "e1",
        occurredAt: NOW,
        userId: USER,
        schemaVersion: EVENT_SCHEMA_VERSION,
        type: "ask.budget_category",
        payload: {
          questionId: "q1",
          kind: "budget_category",
          subjectRef,
          options: [{ value: "food", labelKey: "Food" }],
          expiresAt: "2026-11-03T00:00:00.000Z",
          params: {},
        },
      } as unknown as EventEnvelope);
      const ref = subjectRef.split(":")[1];
      const items = (await todo(app)).filter((i) => i.kind === "transaction_unassigned");
      expect(items.find((i) => i.ref === ref)?.messagedAt).toBe(NOW);
      await actionItems.runDigest(USER);
      expect(state.digests.flat()).not.toContain(ref);
    },
  );
});

describe("balance_mismatch", () => {
  it("lists a balance gap from the time it was found until it is answered", async () => {
    const { state, create } = setup();
    const app = await create();
    state.anomalies = [gap("g1")];
    expect(await todo(app)).toMatchObject([
      {
        kind: "balance_mismatch",
        ownerService: "budget",
        ref: "g1",
        title: { key: "budget.action.balance_mismatch", params: { amountVnd: 15_000 } },
        openedAt: AT,
        link: "/anomalies",
      },
    ]);
    state.anomalies = [];
    expect(await todo(app)).toEqual([]);
  });
});

describe("template_confirmation", () => {
  it("lists a receipt waiting for confirmation until it is confirmed", async () => {
    const { state, create } = setup();
    const app = await create();
    state.anomalies = [confirmation("k1")];
    expect(await todo(app)).toMatchObject([
      {
        kind: "template_confirmation",
        ownerService: "budget",
        ref: "k1",
        title: { key: "budget.action.template_confirmation", params: { amountVnd: 90_000 } },
        openedAt: AT,
        link: "/receipts/r-k1",
      },
    ]);
    state.anomalies = [];
    expect(await todo(app)).toEqual([]);
  });
});

describe("cycle_funding", () => {
  it("lists each unconfirmed transfer while the cycle awaits funds", async () => {
    const { state, create } = setup();
    const app = await create();
    state.cycleState = "awaiting_funds";
    state.accounts = [
      account("a1", 1_000_000, false),
      account("a2", 500_000, true),
      account("a3", 0, false),
    ];
    expect(await todo(app)).toMatchObject([
      {
        kind: "cycle_funding",
        ownerService: "budget",
        ref: "c1:a1",
        title: {
          key: "budget.action.cycle_funding",
          params: { account: "Bank a1", amountVnd: 1_000_000 },
        },
        link: "/budget/funding",
      },
    ]);
    state.accounts = [account("a1", 1_000_000, true)];
    expect(await todo(app)).toEqual([]);
  });

  it("does not read the transfer list in any other cycle state", async () => {
    const { state, create } = setup();
    const app = await create();
    await todo(app);
    expect(state.calls.map((c) => c.url)).toEqual(["/budget/overview"]);
  });
});

describe("budget reads", () => {
  it("keeps the listed items when budget cannot be read", async () => {
    const { state, create } = setup();
    const app = await create();
    state.anomalies = [gap("g1")];
    await todo(app);
    state.down = true;
    expect((await todo(app)).map((i) => i.ref)).toEqual(["g1"]);
    state.down = false;
    state.cycleState = "awaiting_funds";
    state.fundingDown = true;
    state.anomalies = [];
    expect((await todo(app)).map((i) => i.ref)).toEqual(["g1"]);
  });

  it("keeps the items when budget could not read the state of a receipt", async () => {
    const { state, create } = setup();
    const app = await create();
    state.anomalies = [confirmation("confirm-r1")];
    await todo(app);
    // The row comes back as the plain unknown expense it was before it was read.
    state.receiptsUnread = true;
    state.anomalies = [unknownExpense("n1")];
    expect((await todo(app)).map((i) => [i.kind, i.ref])).toEqual([
      ["template_confirmation", "confirm-r1"],
    ]);
    state.receiptsUnread = false;
    state.anomalies = [];
    expect(await todo(app)).toEqual([]);
  });

  it("has no budget items for a user without a cycle", async () => {
    const { state, create } = setup();
    const app = await create();
    state.anomalies = [gap("g1")];
    await todo(app);
    state.noCycle = true;
    expect(await todo(app)).toEqual([]);
  });
});
