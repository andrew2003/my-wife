import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ActionItemsResponseSchema,
  EVENT_SCHEMA_VERSION,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp, type NotifyDeps } from "../src/app";
import { createActionItemService } from "../src/action-items/action-item-service";
import { readActiveUserIds } from "../src/action-items/collector";
import { consumeNotifyEvents, NOTIFY_SUBJECTS } from "../src/consumer";
import type { TelegramBotService } from "../src/channels/telegram-bots";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "u1";
const NOW = "2026-11-02T01:00:00.000Z";

const ask = (questionId: string, userId = USER): EventEnvelope =>
  ({
    id: `evt-${questionId}`,
    occurredAt: NOW,
    userId,
    schemaVersion: EVENT_SCHEMA_VERSION,
    type: "ask.budget_category",
    payload: {
      questionId,
      kind: "budget_category",
      subjectRef: `anomaly:${questionId}`,
      options: [{ value: "food", labelKey: "Food" }],
      expiresAt: "2026-11-03T00:00:00.000Z",
      params: {},
    },
  }) as unknown as EventEnvelope;

const penalty = (id: string, status: "suspended" | "due" | "paid") => ({
  id,
  source: "monitoring",
  amountVnd: 50_000,
  status,
  // 00:30 on 9 November in Asia/Ho_Chi_Minh.
  dueDate: "2026-11-08T17:30:00.000Z",
  transferCode: "PHAT1",
  paymentTransactionId: null,
  auditRefs: [],
  contractId: null,
});

const fault = (id: string) => ({
  id,
  type: "late_start",
  occurredAt: "2026-11-01T02:00:00.000Z",
  signalRef: "s1",
  reasonRef: null,
  weightSnapshot: 1,
  points: 1,
  status: "pending_reason",
  outcome: null,
  faultDeadline: "2026-11-02T17:00:00.000Z",
  waiver: null,
  systemCause: null,
});

function setup() {
  const state = {
    penalties: [] as ReturnType<typeof penalty>[],
    faults: [] as ReturnType<typeof fault>[],
    down: false,
    faultsDown: false,
    hang: false,
    calls: [] as { url: string; userId: string | null }[],
    digests: [] as string[][],
  };
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    state.calls.push({
      url: url.pathname + url.search,
      userId: new Headers(init?.headers).get("x-user-id"),
    });
    if (state.hang) return new Promise<Response>(() => {});
    if (state.faultsDown && url.pathname === "/faults") return new Response("{}", { status: 503 });
    if (state.down) return new Response("{}", { status: 503 });
    if (url.pathname === "/budget/overview") {
      return Response.json(
        { ok: false, error: { code: "budget.cycle_not_found" } },
        { status: 404 },
      );
    }
    if (url.pathname === "/penalties") {
      return Response.json({
        ok: true,
        data: { penalties: state.penalties, suspendedTotalVnd: 0 },
      });
    }
    // Two pages of one fault each, to follow the cursor.
    const at = Number(url.searchParams.get("cursor") ?? "0");
    return Response.json({
      ok: true,
      data: {
        faults: state.faults.slice(at, at + 1),
        nextCursor: at + 1 < state.faults.length ? String(at + 1) : null,
      },
    });
  }) as typeof fetch;
  const clock = { now: NOW };
  const actionItems = createActionItemService({
    now: () => new Date(clock.now),
    settings: { get: async () => ({ timeZone: "Asia/Ho_Chi_Minh" }) },
    sendDigest: async (_userId, items) => void state.digests.push(items.map((i) => i.ref)),
  });
  const create = (extra: NotifyDeps = {}) =>
    createApp(config, {
      actionItems,
      now: () => new Date(clock.now),
      dispatchSettings: { get: async () => ({ timeZone: "Asia/Ho_Chi_Minh" }) },
      collectActionItems: {
        rulesUrl: () => "http://rules",
        budgetUrl: () => "http://budget",
        fetch: fetchFake,
        deadlineMs: 50,
      },
      ...extra,
    });
  return { state, clock, actionItems, create };
}

async function todo(app: Awaited<ReturnType<typeof createApp>>, userId = USER) {
  const res = await app.inject({ url: "/action-items", headers: { "x-user-id": userId } });
  const body = ActionItemsResponseSchema.parse(res.json());
  if (!body.ok) throw new Error(body.error.code);
  return body.data.items;
}

const issued = (penaltyId: string, occurredAt: string, id = `penalty-issued-${penaltyId}`) =>
  ({
    id,
    occurredAt,
    userId: USER,
    schemaVersion: EVENT_SCHEMA_VERSION,
    type: "penalty.issued",
    payload: {
      penaltyId,
      source: "monitoring",
      amountVnd: 50_000,
      transferCode: "PHAT1",
      dueDate: "2026-11-08T17:30:00.000Z",
    },
  }) as unknown as EventEnvelope;

describe("penalty_due opened time", () => {
  const DUE_SINCE = "2026-10-30T02:00:00.000Z";

  it("is the time the penalty became due, not the time of the first collection", async () => {
    const { state, create } = setup();
    const app = await create();
    state.penalties = [penalty("p1", "due")];
    await app.onPenaltyIssued(issued("p1", DUE_SINCE));
    expect(await todo(app)).toMatchObject([{ ref: "p1", openedAt: DUE_SINCE }]);
  });

  it("is corrected when a collection read the penalty before its event arrived", async () => {
    const { state, create } = setup();
    const app = await create();
    state.penalties = [penalty("p1", "due")];
    await todo(app);
    await app.onPenaltyIssued(issued("p1", DUE_SINCE));
    expect(await todo(app)).toMatchObject([{ ref: "p1", openedAt: DUE_SINCE }]);
  });

  it("does not move when the payment is asked for again", async () => {
    const { state, clock, create } = setup();
    const app = await create();
    state.penalties = [penalty("p1", "due")];
    await app.onPenaltyIssued(issued("p1", DUE_SINCE));
    clock.now = "2026-11-03T01:00:00.000Z";
    await app.onPenaltyIssued(issued("p1", clock.now, "penalty-owed-p1-r1"));
    expect(await todo(app)).toMatchObject([{ ref: "p1", openedAt: DUE_SINCE }]);
  });

  it("leaves the other rules items as they are", async () => {
    const { state, create } = setup();
    const app = await create();
    state.faults = [fault("f1")];
    await todo(app);
    state.down = true;
    state.penalties = [penalty("p1", "due")];
    await app.onPenaltyIssued(issued("p1", DUE_SINCE));
    expect((await todo(app)).map((i) => i.ref).sort()).toEqual(["f1", "p1"]);
  });

  it("is handed over by the consumer", async () => {
    const handled: string[] = [];
    const acked: string[] = [];
    const other = async () => {};
    async function* messages() {
      yield {
        string: () => JSON.stringify(issued("p1", DUE_SINCE)),
        ack: () => void acked.push("p1"),
        nak: () => {},
        term: () => {},
      };
    }
    await consumeNotifyEvents(
      messages(),
      {
        onAsk: other,
        onAnomalyResolved: other,
        onScheduleNotice: other,
        onUserUpdated: other,
        onPenaltyIssued: async (event) => void handled.push(event.type),
      },
      { warn: () => {}, error: () => {} },
    );
    expect(NOTIFY_SUBJECTS).toContain("penalty.issued");
    expect(handled).toEqual(["penalty.issued"]);
    expect(acked).toEqual(["p1"]);
  });
});

describe("a late or redelivered penalty.issued", () => {
  const DUE_SINCE = "2026-10-30T02:00:00.000Z";
  // What rules holds after the amount was raised: a later due date as well.
  const raised = {
    ...penalty("p1", "due"),
    amountVnd: 80_000,
    dueDate: "2026-11-20T17:30:00.000Z",
  };
  const raisedItem = {
    ref: "p1",
    openedAt: DUE_SINCE,
    title: { params: { amountVnd: 80_000, dueDate: "2026-11-21" } },
    dueAt: "2026-11-20T17:30:00.000Z",
  };

  async function view(app: Awaited<ReturnType<typeof createApp>>) {
    const res = await app.inject({ url: "/action-items", headers: { "x-user-id": USER } });
    const body = ActionItemsResponseSchema.parse(res.json());
    if (!body.ok) throw new Error(body.error.code);
    return body.data;
  }

  // A retracted penalty is not in the list rules answers with.
  const gone = [
    ["paid", [penalty("p1", "paid")]],
    ["retracted", []],
  ] as const;

  it.each(gone)("opens no item for a penalty that was %s", async (_name, ledger) => {
    const { state, actionItems, create } = setup();
    const app = await create();
    state.penalties = [...ledger];
    await app.onPenaltyIssued(issued("p1", DUE_SINCE));
    expect(await actionItems.list(USER)).toEqual([]);
    expect(await view(app)).toMatchObject({ items: [], doneTodayCount: 0 });
  });

  it.each(gone)("does not bring back the item of a %s penalty", async (_name, ledger) => {
    const { state, actionItems, create } = setup();
    const app = await create();
    state.penalties = [penalty("p1", "due")];
    await app.onPenaltyIssued(issued("p1", DUE_SINCE));
    await todo(app);
    state.penalties = [...ledger];
    expect(await view(app)).toMatchObject({ items: [], doneTodayCount: 1 });
    await app.onPenaltyIssued(issued("p1", DUE_SINCE));
    expect(await actionItems.list(USER)).toEqual([]);
    expect(await view(app)).toMatchObject({ items: [], doneTodayCount: 1 });
  });

  it("does not bring back a resolved item while rules cannot be read", async () => {
    const { state, actionItems, create } = setup();
    const app = await create();
    state.penalties = [penalty("p1", "due")];
    await todo(app);
    state.penalties = [];
    await todo(app);
    state.down = true;
    // Thrown, so that the event is delivered again.
    await expect(app.onPenaltyIssued(issued("p1", DUE_SINCE))).rejects.toThrow();
    expect(await actionItems.list(USER)).toEqual([]);
    expect(await view(app)).toMatchObject({ items: [], doneTodayCount: 1 });
  });

  it.each([
    ["read", false],
    ["not read", true],
  ])("keeps a raised amount and due date when rules is %s", async (_name, down) => {
    const { state, create } = setup();
    const app = await create();
    state.penalties = [raised];
    await todo(app);
    state.down = down;
    await app.onPenaltyIssued(issued("p1", DUE_SINCE));
    expect(await todo(app)).toMatchObject([raisedItem]);
  });

  it("opens the item with the amount and due date of the ledger", async () => {
    const { state, create } = setup();
    const app = await create();
    state.penalties = [raised];
    await app.onPenaltyIssued(issued("p1", DUE_SINCE));
    state.down = true;
    expect(await todo(app)).toMatchObject([raisedItem]);
  });
});

describe("penalty_due", () => {
  it("lists a due penalty and removes it once paid", async () => {
    const { state, create } = setup();
    const app = await create();
    state.penalties = [penalty("p1", "due"), penalty("p2", "suspended"), penalty("p3", "paid")];
    expect(await todo(app)).toMatchObject([
      {
        kind: "penalty_due",
        ownerService: "rules",
        ref: "p1",
        title: {
          key: "rules.action.penalty_due",
          params: { amountVnd: 50_000, dueDate: "2026-11-09" },
        },
        dueAt: "2026-11-08T17:30:00.000Z",
        link: "/penalties",
        urgent: true,
      },
    ]);
    expect(state.calls.every((c) => c.userId === USER)).toBe(true);
    state.penalties = [penalty("p1", "paid")];
    expect(await todo(app)).toEqual([]);
  });
});

describe("fault_pending_reason", () => {
  it("lists every pending fault over all pages and removes it once it leaves the state", async () => {
    const { state, create } = setup();
    const app = await create();
    state.faults = [fault("f1"), fault("f2")];
    const items = await todo(app);
    expect(items.map((i) => i.ref)).toEqual(["f1", "f2"]);
    expect(items[0]).toMatchObject({
      kind: "fault_pending_reason",
      ownerService: "rules",
      title: { key: "rules.action.fault_pending_reason", params: {} },
      openedAt: "2026-11-01T02:00:00.000Z",
      dueAt: "2026-11-02T17:00:00.000Z",
      link: "/faults",
    });
    expect(state.calls.some((c) => c.url.includes("status=pending_reason"))).toBe(true);
    state.faults = [];
    expect(await todo(app)).toEqual([]);
  });

  it("keeps the items it has when rules cannot be read", async () => {
    const { state, create } = setup();
    const app = await create();
    state.faults = [fault("f1")];
    await todo(app);
    state.down = true;
    expect((await todo(app)).map((i) => i.ref)).toEqual(["f1"]);
  });

  it("applies neither rules kind when only the fault read fails", async () => {
    const { state, create } = setup();
    const app = await create();
    state.penalties = [penalty("p1", "due")];
    state.faults = [fault("f1")];
    await todo(app);
    state.penalties = [penalty("p2", "due")];
    state.faultsDown = true;
    expect((await todo(app)).map((i) => i.ref).sort()).toEqual(["f1", "p1"]);
  });

  it("answers with the stored list when rules hangs", async () => {
    const { state, create } = setup();
    const app = await create();
    state.faults = [fault("f1")];
    await todo(app);
    state.hang = true;
    expect((await todo(app)).map((i) => i.ref)).toEqual(["f1"]);
  });

  it("does not duplicate an item on repeated or concurrent reads", async () => {
    const { state, create } = setup();
    const app = await create();
    state.faults = [fault("f1")];
    await Promise.all([todo(app), todo(app)]);
    expect(await todo(app)).toHaveLength(1);
  });
});

describe("question_open", () => {
  it("lists a waiting question until it is answered", async () => {
    const { create } = setup();
    const app = await create();
    await app.onAsk(ask("q1"));
    await app.onAsk(ask("q1"));
    expect(await todo(app)).toMatchObject([
      {
        kind: "question_open",
        ownerService: "notify",
        ref: "q1",
        title: { key: "notify.action.question_open", params: {} },
        dueAt: "2026-11-03T00:00:00.000Z",
        link: "/inbox",
        // No chat is linked, so the bot has not messaged about it.
        messagedAt: null,
      },
    ]);
    const res = await app.inject({
      method: "POST",
      url: "/questions/answer",
      headers: { "x-user-id": USER },
      payload: { questionId: "q1", value: "food" },
    });
    expect(res.statusCode).toBeLessThan(300);
    expect(await todo(app)).toEqual([]);
  });

  it("does not list the optional late-night question as something to do", async () => {
    const { create } = setup();
    const app = await create();
    const late = ask("q1");
    await app.onAsk({
      ...late,
      type: "ask.routine_checkin",
      payload: {
        ...(late.payload as object),
        kind: "routine_checkin",
        subjectRef: "routine:sleep:late_night",
      },
    } as typeof late);
    expect(await todo(app)).toEqual([]);
  });

  it("drops an expired question, also before the expiry sweep", async () => {
    const { clock, create } = setup();
    const app = await create();
    await app.onAsk(ask("q1"));
    expect(await todo(app)).toHaveLength(1);
    clock.now = "2026-11-03T00:00:00.000Z";
    expect(await todo(app)).toEqual([]);
  });

  it("shows a question only to its user", async () => {
    const { create } = setup();
    const app = await create();
    await app.onAsk(ask("q1", "u2"));
    expect(await todo(app)).toEqual([]);
    expect(await todo(app, "u2")).toHaveLength(1);
  });
});

describe("question_open delivered to a chat", () => {
  it("counts as messaged, so the digest does not repeat it", async () => {
    const { state, actionItems, create } = setup();
    const bots = {
      linkedChatId: async () => "chat-1",
      deliver: async () => true,
      channelFor: async () => undefined,
      onLinkedUpdate: () => {},
    } as unknown as TelegramBotService;
    const app = await create({ telegramBots: bots });
    await app.onAsk(ask("q1"));
    expect(await todo(app)).toMatchObject([{ ref: "q1", messagedAt: NOW, inNextDigest: false }]);
    expect(await actionItems.runDigest(USER)).toBe(0);
    expect(state.digests).toEqual([]);
  });
});

describe("collection for the digest", () => {
  it("reads the active accounts from identity as an internal caller", async () => {
    const seen: (string | null)[] = [];
    const fetchFake = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("x-internal-service"));
      return Response.json({ ok: true, data: { userIds: ["u1", "u2"] } });
    }) as typeof fetch;
    expect(await readActiveUserIds("http://identity", fetchFake)).toEqual(["u1", "u2"]);
    expect(seen).toEqual(["notify"]);
  });

  it("fills the list without anyone opening the screen", async () => {
    const { state, actionItems, create } = setup();
    const app = await create();
    state.penalties = [penalty("p1", "due")];
    await app.refreshActionItems(USER);
    expect(await actionItems.userIds()).toEqual([USER]);
    await actionItems.runDigest(USER);
    expect(state.digests).toEqual([["p1"]]);
  });
});
