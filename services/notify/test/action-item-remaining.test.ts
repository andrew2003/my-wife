/** The action item kinds read from identity, budget, ai and ingest, and the failing chat (#1411). */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ActionItemsResponseSchema,
  EVENT_SCHEMA_VERSION,
  SETTINGS,
  type ActionItemView,
  type EventEnvelope,
} from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { createActionItemService } from "../src/action-items/action-item-service";
import { createActionItemDigestTick } from "../src/action-items/digest-tick";
import { SETUP_ANSWER_KEYS } from "../src/action-items/setup-items";
import type { TelegramBotService } from "../src/channels/telegram-bots";
import type { DispatchSettings } from "../src/dispatch/dispatcher";
import { renderMessage } from "../src/i18n";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "u1";
// Monday of week 4, 12:00 in Ho Chi Minh City.
const NOW = "2026-11-23T05:00:00.000Z";

const defaults = () =>
  Object.fromEntries(SETUP_ANSWER_KEYS.map((key) => [key, SETTINGS[key].default])) as Record<
    string,
    unknown
  >;

const cycleOf = (over: Record<string, unknown>) => ({
  id: "c1",
  sequence: 1,
  weeks: 4,
  firstDay: "2026-11-02",
  state: "running",
  openedAt: null,
  closedAt: null,
  commitmentId: null,
  ...over,
});

const keyView = (over: Record<string, unknown> = {}) => ({
  provider: "anthropic",
  model: "m",
  keyId: "key_1",
  valid: true,
  role: "primary",
  ...over,
});

const mailSetting = (over: Record<string, unknown> = {}) => ({
  bankAccountId: "a1",
  bankBin: "970436",
  senderKey: "vcb",
  senderAddress: "bank@example.com",
  bankAccountHint: "1234",
  expectMail: true,
  testState: "read",
  ...over,
});

function setup() {
  const clock = new SimClock(NOW);
  const state = {
    accounts: [USER],
    stepSkipped: false,
    values: defaults(),
    cycle: cycleOf({}),
    weekIndex: 1,
    signedAt: undefined as string | undefined,
    noNextDraft: false,
    keys: [] as unknown[],
    degraded: null as string | null,
    mail: [] as unknown[],
    down: new Set<string>(),
    failing: false,
    linked: true,
    sent: [] as string[],
  };
  const answer = (data: unknown) => Response.json({ ok: true, data });
  const fetchFake = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (state.down.has(path)) return new Response("{}", { status: 503 });
    switch (path) {
      case "/internal/users":
        return answer({ userIds: state.accounts });
      case "/onboarding/steps/qa_templates":
        return answer({ step: "qa_templates", completed: true, skipped: state.stepSkipped });
      case "/settings":
        return answer({ values: state.values });
      case "/budget/overview":
        return answer({
          cycle: state.cycle,
          weekIndex: state.weekIndex,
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
          transactions: [],
          anomalies: [],
        });
      case "/budget/funding":
        return answer({ cycle: state.cycle, accounts: [] });
      case "/budget/sheet":
        if (state.noNextDraft) {
          return Response.json(
            { ok: false, error: { code: "budget.no_next_draft" } },
            { status: 404 },
          );
        }
        return answer({
          cycle: {
            id: "c2",
            state: "draft",
            firstDay: "2026-11-30",
            lastDay: "2026-12-27",
            weeks: 4,
            weekIndex: null,
            totalVnd: 0,
            weekSplit: "even",
            weekLimitsVnd: [],
            ...(state.signedAt ? { signedAt: state.signedAt } : {}),
          },
          readOnly: false,
          fixedCostsNote: null,
          tabs: { categories: [] },
        });
      case "/keys":
        return answer({ keys: state.keys, nextCursor: null });
      case "/status/degraded":
        return answer({ degraded: state.degraded !== null, reason: state.degraded });
      case "/bank-mail-settings":
        return answer({ settings: state.mail });
      case "/penalties":
        return answer({ penalties: [], suspendedTotalVnd: 0 });
      default:
        return answer({ faults: [], nextCursor: null });
    }
  }) as typeof fetch;
  const dispatch: DispatchSettings = {
    quietHours: { from: "23:00", to: "06:30" },
    timeZone: "Asia/Ho_Chi_Minh",
    deliveryRetries: 1,
  };
  const actionItems = createActionItemService({
    now: () => clock.now(),
    settings: { get: async () => dispatch },
    sendDigest: async () => {},
  });
  const bots = {
    linkedChatId: async () => (state.linked ? "chat-1" : undefined),
    deliver: async (_userId: string, message: { message: { key: string } }) => {
      if (!state.linked) return false;
      if (state.failing) throw new Error("chat is down");
      state.sent.push(message.message.key);
      return true;
    },
    confirm: async () => {},
    channelFor: async () => undefined,
    onLinkedUpdate: () => {},
  } as unknown as TelegramBotService;
  const app = createApp(config, {
    actionItems,
    telegramBots: bots,
    now: () => clock.now(),
    dispatchSettings: { get: async () => dispatch },
    collectActionItems: {
      rulesUrl: () => "http://rules",
      budgetUrl: () => "http://budget",
      identityUrl: () => "http://identity",
      aiUrl: () => "http://ai",
      ingestUrl: () => "http://ingest",
      fetch: fetchFake,
      deadlineMs: 500,
    },
  });
  const todo = async (): Promise<ActionItemView[]> => {
    const res = await app.inject({ url: "/action-items", headers: { "x-user-id": USER } });
    const body = ActionItemsResponseSchema.parse(res.json());
    if (!body.ok) throw new Error(body.error.code);
    return body.data.items;
  };
  const of = async (kind: string) => (await todo()).filter((i) => i.kind === kind);
  return { clock, state, app, actionItems, todo, of };
}

const envelope = (id: string, type: string, payload: unknown): EventEnvelope =>
  ({
    id,
    type,
    occurredAt: NOW,
    userId: USER,
    schemaVersion: EVENT_SCHEMA_VERSION,
    payload,
  }) as unknown as EventEnvelope;

const ask = (id: string) =>
  envelope(`e-${id}`, "ask.budget_category", {
    questionId: id,
    kind: "budget_category",
    subjectRef: `anomaly:${id}`,
    options: [{ value: "food", labelKey: "Food" }],
    expiresAt: "2026-11-30T00:00:00.000Z",
    params: {},
  });

const lunch = (id: string) =>
  envelope(id, "routine.reminder_due", {
    routine: "meal",
    dueAt: NOW,
    messageKey: "routine.meal_reminder.lunch",
    params: { from: "11:30", to: "13:30", minutes: 30 },
  });

const text = (item: ActionItemView) => renderMessage(item.title, "en");

describe("setup_incomplete", () => {
  it("lists skipped setup questions until one answer holds a user value", async () => {
    const { state, of } = setup();
    state.stepSkipped = true;
    const items = await of("setup_incomplete");
    expect(items).toMatchObject([
      {
        ownerService: "identity",
        ref: "setup-questions",
        title: { key: "identity.action.setup_questions", params: {} },
        urgent: false,
        dueAt: null,
        link: "/routines",
      },
    ]);
    expect(text(items[0]!)).not.toBe(items[0]!.title.key);
    state.values["routine.wake.time"] = "05:45";
    expect(await of("setup_incomplete")).toEqual([]);
  });

  it("is absent when the step was not skipped or the account is not active", async () => {
    const { state, of } = setup();
    expect(await of("setup_incomplete")).toEqual([]);
    state.stepSkipped = true;
    state.accounts = [];
    expect(await of("setup_incomplete")).toEqual([]);
  });

  it.each([
    ["/onboarding/steps/qa_templates", { stepSkipped: false }],
    ["/settings", { values: { ...defaults(), "budget.cycle_weeks": 5 } }],
    ["/internal/users", { accounts: [] as string[] }],
  ])("keeps the list when %s cannot be read", async (path, resolved) => {
    const { state, of } = setup();
    state.stepSkipped = true;
    await of("setup_incomplete");
    state.down.add(path);
    Object.assign(state, resolved);
    expect(await of("setup_incomplete")).toHaveLength(1);
    state.down.clear();
    expect(await of("setup_incomplete")).toEqual([]);
  });

  it("knows the same setup answer settings as identity", () => {
    const source = readFileSync(new URL("../../identity/src/app.ts", import.meta.url), "utf8");
    const list = /const SETUP_ANSWER_KEYS[^=]*=\s*\[([^\]]*)\]/.exec(source)?.[1] ?? "";
    expect([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual([...SETUP_ANSWER_KEYS]);
  });
});

describe("commitment_unsigned", () => {
  it("opens in the last budget week and goes when the next cycle is signed", async () => {
    const { state, of } = setup();
    state.weekIndex = 3;
    expect(await of("commitment_unsigned")).toEqual([]);
    state.weekIndex = 4;
    const items = await of("commitment_unsigned");
    expect(items).toMatchObject([
      {
        ownerService: "budget",
        ref: "c1",
        title: {
          key: "budget.action.commitment_unsigned",
          params: { fromDate: "2026-11-30", toDate: "2026-12-27" },
        },
        urgent: true,
        // Midnight of 30 November in Ho Chi Minh City.
        dueAt: "2026-11-29T17:00:00.000Z",
        link: "/budget/sheet?tab=rules&cycle=next",
      },
    ]);
    state.signedAt = NOW;
    expect(await of("commitment_unsigned")).toEqual([]);
  });

  it.each(["closing", "closed"])("is open while the current cycle is %s", async (cycleState) => {
    const { state, of } = setup();
    state.cycle = cycleOf({ state: cycleState });
    expect(await of("commitment_unsigned")).toHaveLength(1);
  });

  it.each(["draft", "awaiting_funds"])("is closed while the cycle is %s", async (cycleState) => {
    const { state, of } = setup();
    state.cycle = cycleOf({ state: cycleState });
    state.weekIndex = 4;
    expect(await of("commitment_unsigned")).toEqual([]);
  });

  it("counts a missing next draft as unsigned", async () => {
    const { state, of } = setup();
    state.weekIndex = 4;
    state.noNextDraft = true;
    expect(await of("commitment_unsigned")).toMatchObject([
      { title: { params: { fromDate: "2026-11-30", toDate: "2026-12-27" } } },
    ]);
  });

  it("keeps the list on any other failure of the sheet", async () => {
    const { state, of } = setup();
    state.weekIndex = 4;
    await of("commitment_unsigned");
    state.down.add("/budget/sheet");
    state.signedAt = NOW;
    expect(await of("commitment_unsigned")).toHaveLength(1);
  });
});

describe("channel_unhealthy: the API key", () => {
  it.each([
    ["an invalid primary key", [keyView({ valid: false })], null],
    ["a refused key", [keyView()], "key_invalid"],
    ["no credit", [keyView()], "no_credit"],
  ])("lists %s until it works again", async (_name, keys, degraded) => {
    const { state, of } = setup();
    state.keys = keys;
    state.degraded = degraded;
    const items = await of("channel_unhealthy");
    expect(items).toMatchObject([
      {
        ownerService: "ai",
        ref: "llm_key",
        title: { key: "ai.action.llm_key_failed", params: {} },
        urgent: true,
        link: "/settings?section=model",
      },
    ]);
    expect(text(items[0]!)).not.toBe(items[0]!.title.key);
    state.keys = [keyView()];
    state.degraded = null;
    expect(await of("channel_unhealthy")).toEqual([]);
  });

  it.each([
    ["provider_down", [keyView()], "provider_down"],
    ["token_cap", [keyView()], "token_cap"],
    ["no key", [], null],
    ["an invalid key of another role", [keyView({ valid: false, role: "fallback" })], null],
  ])("does not count %s", async (_name, keys, degraded) => {
    const { state, of } = setup();
    state.keys = keys as unknown[];
    state.degraded = degraded;
    expect(await of("channel_unhealthy")).toEqual([]);
  });

  it.each(["/keys", "/status/degraded"])("keeps the list when %s fails", async (path) => {
    const { state, of } = setup();
    state.keys = [keyView({ valid: false })];
    await of("channel_unhealthy");
    state.keys = [keyView()];
    state.down.add(path);
    expect(await of("channel_unhealthy")).toHaveLength(1);
  });
});

describe("channel_unhealthy: bank mail", () => {
  it("lists each account whose expected mail failed its test", async () => {
    const { state, of } = setup();
    state.mail = [
      mailSetting({ testState: "failed" }),
      mailSetting({ bankAccountId: "a2", testState: "failed", expectMail: false }),
      mailSetting({ bankAccountId: "a3" }),
    ];
    const items = await of("channel_unhealthy");
    expect(items).toMatchObject([
      {
        ownerService: "ingest",
        ref: "bank_mail:a1",
        title: { key: "ingest.action.bank_mail_failed", params: { hint: "1234" } },
        link: "/budget/sheet?tab=accounts",
      },
    ]);
    expect(text(items[0]!)).toContain("1234");
    state.down.add("/bank-mail-settings");
    state.mail = [];
    expect(await of("channel_unhealthy")).toHaveLength(1);
    state.down.clear();
    expect(await of("channel_unhealthy")).toEqual([]);
  });
});

const chatItem = {
  kind: "channel_unhealthy",
  ownerService: "notify",
  ref: "chat_bot",
  title: { key: "notify.action.chat_bot_failed", params: {} },
  urgent: true,
  link: "/settings?section=channels",
};

describe("channel_unhealthy: the chat bot", () => {
  it("opens for a refused question, survives a collection and goes on the next delivery", async () => {
    const { state, app, of, todo } = setup();
    state.failing = true;
    await app.onAsk(ask("q1"));
    // Each read collects the open questions again.
    expect(await of("channel_unhealthy")).toMatchObject([chatItem]);
    expect(await of("channel_unhealthy")).toMatchObject([chatItem]);
    expect((await todo()).filter((i) => i.kind === "question_open")).toHaveLength(1);
    expect(text((await of("channel_unhealthy"))[0]!)).not.toBe(chatItem.title.key);
    state.failing = false;
    await app.onAsk(ask("q2"));
    expect(await of("channel_unhealthy")).toEqual([]);
  });

  it("does not open for a user without a linked chat", async () => {
    const { state, app, of } = setup();
    state.linked = false;
    await app.onAsk(ask("q1"));
    expect(await of("channel_unhealthy")).toEqual([]);
  });

  it("opens only when the retries of a schedule notice are used up", async () => {
    const { clock, state, app, of } = setup();
    state.failing = true;
    await app.onScheduleNotice(lunch("r1"));
    expect(await of("channel_unhealthy")).toEqual([]);
    await clock.advanceBy(60_000);
    await app.runNoticeRetries();
    expect(await of("channel_unhealthy")).toMatchObject([chatItem]);
    state.failing = false;
    await app.onScheduleNotice(lunch("r2"));
    expect(await of("channel_unhealthy")).toEqual([]);
  });

  it("opens when the digest of held messages is given up", async () => {
    const { clock, state, app, of } = setup();
    await clock.advanceBy(13 * 3_600_000); // 01:00, quiet hours
    await app.onScheduleNotice(lunch("r1"));
    state.failing = true;
    await clock.advanceBy(6.5 * 3_600_000); // 07:30, past the morning digest
    await app.runNoticeRetries();
    expect(await of("channel_unhealthy")).toEqual([]);
    await clock.advanceBy(10 * 60_000);
    await app.runNoticeRetries();
    expect(await of("channel_unhealthy")).toMatchObject([chatItem]);
  });

  it("opens when the action item digest is given up", async () => {
    const { clock, state, app, actionItems, of } = setup();
    const tick = createActionItemDigestTick({
      now: () => clock.now(),
      actionItems: {
        userIds: async () => [USER],
        runDigest: async () => {
          await app.deliverOutbound(USER, {
            id: "todo-1",
            class: "digest",
            message: { key: "notify.todo_digest", params: { count: 1 } },
            locale: "en",
            sourceService: "notify",
            isWakeUp: false,
            createdAt: clock.now().toISOString(),
          });
          return 1;
        },
      },
      settings: { get: async () => ({ deliveryRetries: 0, timeZone: "Asia/Ho_Chi_Minh" }) },
      activeUserIds: async () => [],
      refresh: async () => {},
      runNoticeRetries: async () => {},
      onDigestGivenUp: (userId, err) => app.digestGivenUp(userId, err),
      log: { error: () => {} },
    });
    state.failing = true;
    await tick.run();
    expect(await of("channel_unhealthy")).toMatchObject([chatItem]);
    expect(await actionItems.list(USER)).toHaveLength(1);
  });

  it.each(["test", "confirm"])("goes after a successful channel %s", async (action) => {
    const { state, app, of } = setup();
    state.failing = true;
    await app.onAsk(ask("q1"));
    state.failing = false;
    const res = await app.inject({
      method: "POST",
      url: `/channels/telegram/${action}`,
      headers: { "x-user-id": USER },
      ...(action === "confirm" ? { payload: { code: "123456" } } : {}),
    });
    expect(res.statusCode).toBe(200);
    expect(await of("channel_unhealthy")).toEqual([]);
  });
});
