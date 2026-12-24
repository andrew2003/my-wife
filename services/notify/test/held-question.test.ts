/** A question asked in quiet hours reaches the chat only after them (#1476, spec 31 section 1). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { EVENT_SCHEMA_VERSION, type EventEnvelope, type OutboundMessage } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import type { TelegramBotService } from "../src/channels/telegram-bots";
import { InMemoryInbox, type DispatchSettings } from "../src/dispatch/dispatcher";
import { InMemoryQuestionStore } from "../src/questions/question-service";
import { InMemoryHeldStore } from "../src/reminders/held-store";

/** `HH:MM` local on 2026-11-`day` (UTC+7). */
const local = (day: number, time: string) =>
  new Date(`2026-11-${day}T${time}:00+07:00`).toISOString();

let clock: SimClock;
let held: InMemoryHeldStore;
let store: InMemoryQuestionStore;
let inbox: InMemoryInbox;
let sent: { message: OutboundMessage; options: number }[];
let linked: boolean;
let down: boolean;
let settingsDown: boolean;
let settings: DispatchSettings;
let published: EventEnvelope[];
let app: ReturnType<typeof createApp>;

function start() {
  const telegramBots = {
    linkedChatId: async () => (linked ? "1" : undefined),
    deliver: async (_userId: string, message: OutboundMessage, question?: { options: [] }) => {
      if (!linked) return false;
      if (down) throw new Error("chat is down");
      sent.push({ message, options: question?.options.length ?? 0 });
      return true;
    },
    onLinkedUpdate: () => {},
  } as unknown as TelegramBotService;
  app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    inbox,
    heldMessages: held,
    questionStore: store,
    telegramBots,
    now: () => clock.now(),
    userLocale: async () => "en",
    dispatchSettings: {
      get: async () => {
        if (settingsDown) throw new Error("identity is down");
        return settings;
      },
    },
    publish: async (event) => void published.push(event),
  });
}

beforeEach(() => {
  clock = new SimClock(local(23, "12:00"));
  held = new InMemoryHeldStore();
  store = new InMemoryQuestionStore();
  inbox = new InMemoryInbox();
  sent = [];
  published = [];
  linked = true;
  down = false;
  settingsDown = false;
  settings = {
    quietHours: { from: "23:00", to: "06:30" },
    timeZone: "Asia/Ho_Chi_Minh",
    morningDigestTime: "07:00",
    eveningDigestTime: "21:00",
  };
  start();
});
afterEach(async () => {
  await app.close();
});

const ask = (expiresAt = local(25, "00:00")) =>
  app.onAsk({
    id: "evt-q1",
    type: "ask.budget_category",
    occurredAt: clock.now().toISOString(),
    userId: "u1",
    schemaVersion: EVENT_SCHEMA_VERSION,
    payload: {
      questionId: "q1",
      kind: "budget_category",
      subjectRef: "anomaly:a1",
      options: [
        { value: "food", labelKey: "notify.option.food" },
        { value: "other", labelKey: "notify.option.other" },
      ],
      expiresAt,
      params: {},
    },
  } as unknown as EventEnvelope);

const at = async (day: number, time: string) => {
  await clock.advanceTo(local(day, time));
  await app.runNoticeRetries();
};
const askAt = async (day: number, time: string, expiresAt?: string) => {
  await clock.advanceTo(local(day, time));
  await ask(expiresAt);
};
const state = () => store.get("q1")?.question.state;
const answer = () =>
  app.inject({
    method: "POST",
    url: "/questions/answer",
    headers: { "x-user-id": "u1" },
    payload: { questionId: "q1", value: "food" },
  });

describe("a question asked in quiet hours", () => {
  it("is listed at once but sent to chat only when quiet hours end", async () => {
    await askAt(23, "23:10");
    expect(sent).toEqual([]);
    expect(await inbox.list("u1")).toHaveLength(1);
    expect(state()).toBe("delivered_inbox_only");
    await at(24, "06:29");
    expect(sent).toEqual([]);
    await at(24, "06:30");
    expect(sent).toEqual([{ message: expect.objectContaining({ id: "question-q1" }), options: 2 }]);
    expect(state()).toBe("delivered");
    await at(24, "07:00");
    expect(sent).toHaveLength(1);
    expect(await inbox.list("u1")).toHaveLength(1);
    expect((await inbox.list("u1"))[0]?.delivery).toBe("telegram");
    expect(published).toEqual([]);
  });

  it("is sent at once outside quiet hours", async () => {
    await askAt(23, "22:59");
    expect(sent).toHaveLength(1);
    expect(state()).toBe("delivered");
  });

  it("is still sent after a restart", async () => {
    await askAt(23, "23:10");
    await app.close();
    start();
    await at(24, "06:30");
    expect(sent).toHaveLength(1);
  });

  it("is not sent once answered on the web", async () => {
    await askAt(23, "23:10");
    expect((await answer()).json().data.accepted).toBe(true);
    await at(24, "06:30");
    expect(sent).toEqual([]);
    expect(state()).toBe("answered");
    expect(await held.userIds()).toEqual([]);
  });

  it("is not sent once it expired", async () => {
    await askAt(23, "23:10", local(24, "05:00"));
    await at(24, "06:30");
    expect(sent).toEqual([]);
    expect(await held.userIds()).toEqual([]);
  });

  it("stays in Messages only when the chat refuses it", async () => {
    await askAt(23, "23:10");
    down = true;
    await at(24, "06:30");
    down = false;
    await at(24, "07:00");
    expect(sent).toEqual([]);
    expect(state()).toBe("delivered_inbox_only");
    expect(await held.userIds()).toEqual([]);
  });

  it("is not held with no linked chat", async () => {
    linked = false;
    await askAt(23, "23:10");
    expect(state()).toBe("delivered_inbox_only");
    expect(await held.userIds()).toEqual([]);
  });

  it("waits while the quiet hours cannot be read", async () => {
    settingsDown = true;
    await askAt(23, "23:10");
    await at(23, "23:11");
    expect(sent).toEqual([]);
    settingsDown = false;
    await at(24, "06:30");
    expect(sent).toHaveLength(1);
  });

  /** The held row is written before the state moves on: a crash or a run can fall between. */
  const stopBetweenTheWrites = async () => {
    const transition = store.transition.bind(store);
    store.transition = () => false;
    await askAt(23, "23:10");
    store.transition = transition;
    expect(state()).toBe("created");
  };

  it("becomes answerable and is still sent when the state was never moved on", async () => {
    await stopBetweenTheWrites();
    await app.close();
    start();
    await at(23, "23:11");
    expect(state()).toBe("delivered_inbox_only");
    expect(sent).toEqual([]);
    await at(24, "06:30");
    expect(sent).toHaveLength(1);
    expect(state()).toBe("delivered");
  });

  it("is sent when the first run after it comes once quiet hours ended", async () => {
    await stopBetweenTheWrites();
    await at(24, "06:30");
    expect(sent).toHaveLength(1);
    expect(state()).toBe("delivered");
  });

  it("can be answered after such a run", async () => {
    await stopBetweenTheWrites();
    await at(23, "23:11");
    expect((await answer()).json().data.accepted).toBe(true);
  });

  it("still expires when it was left as created", async () => {
    await clock.advanceTo(local(23, "23:10"));
    const transition = store.transition.bind(store);
    store.transition = () => false;
    await ask(local(24, "05:00"));
    store.transition = transition;
    await at(24, "06:30");
    await app.runQuestionExpiry();
    expect(sent).toEqual([]);
    expect(state()).toBe("expired");
    expect(await held.userIds()).toEqual([]);
  });
});
