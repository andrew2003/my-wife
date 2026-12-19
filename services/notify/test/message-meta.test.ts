import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  EVENT_SCHEMA_VERSION,
  InboxResponseSchema,
  SETTINGS,
  type EventEnvelope,
  type OutboundMessage,
} from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { InMemoryChannelLinkStore } from "../src/channels/channel-service";
import { createTelegramBotService, InMemoryBotStore } from "../src/channels/telegram-bots";
import { createDispatcher, InMemoryInbox, type DispatchSettings } from "../src/dispatch/dispatcher";
import { renderMessage } from "../src/i18n";
import { InMemoryQuestionStore } from "../src/questions/question-service";
import { WebhookTelegramFake } from "./helpers/telegram-webhook-fake";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "u1";
const NOW = new Date("2026-12-15T00:00:00.000Z");

function message(over: Partial<OutboundMessage> = {}): OutboundMessage {
  return {
    id: "m1",
    class: "timed",
    message: { key: "notify.test_message", params: {} },
    locale: "en",
    sourceService: "schedule",
    isWakeUp: false,
    createdAt: "2026-12-15T00:00:00.000Z",
    ...over,
  };
}

async function items(app: ReturnType<typeof createApp>) {
  const res = await app.inject({ url: "/inbox", headers: { "x-user-id": USER } });
  const body = InboxResponseSchema.parse(res.json());
  if (!body.ok) throw new Error("expected ok");
  return body.data.items;
}

describe("digest kind", () => {
  it("names the morning and the evening digest and leaves other items empty", async () => {
    const inbox = new InMemoryInbox();
    await inbox.add(USER, {
      message: message({
        id: "d1",
        class: "digest",
        message: { key: "notify.digest.morning", params: {} },
        createdAt: "2026-12-15T01:00:00.000Z",
      }),
      pendingDigest: false,
    });
    await inbox.add(USER, {
      message: message({
        id: "d2",
        class: "digest",
        message: { key: "notify.digest.evening", params: {} },
        createdAt: "2026-12-15T02:00:00.000Z",
      }),
      pendingDigest: false,
    });
    await inbox.add(USER, { message: message(), pendingDigest: false });
    const app = createApp(config, { inbox });
    const byId = Object.fromEntries((await items(app)).map((i) => [i.id, i.digestKind]));
    expect(byId).toEqual({ d1: "morning", d2: "evening", m1: null });
  });
});

describe("delivery of a dispatched message", () => {
  const settings: DispatchSettings = {
    quietHours: SETTINGS["notify.quiet_hours"].default,
    timeZone: "Asia/Ho_Chi_Minh",
    deliveryRetries: 0,
  };
  const build = (inbox: InMemoryInbox, deliver: () => Promise<"telegram" | "discord" | void>) =>
    createDispatcher({
      now: () => new Date("2026-11-02T05:00:00Z"),
      settings: { get: async () => settings },
      inbox,
      deliver,
      deliverDigest: async () => {},
      publish: async () => {},
    });

  it("records the channel the message reached", async () => {
    const inbox = new InMemoryInbox();
    await build(inbox, async () => "discord").send(USER, message());
    const app = createApp(config, { inbox });
    expect((await items(app))[0]!.delivery).toBe("discord");
  });

  it("shows inbox only after a failed delivery, and the message is still listed", async () => {
    const inbox = new InMemoryInbox();
    await build(inbox, async () => {
      throw new Error("down");
    }).send(USER, message());
    const app = createApp(config, { inbox });
    const [item] = await items(app);
    expect(item!.id).toBe("m1");
    expect(item!.delivery).toBe("inbox");
  });

  it("has no delivery for a user message", async () => {
    const app = createApp(config);
    await app.inject({
      method: "POST",
      url: "/thread/entries",
      headers: { "x-user-id": USER },
      payload: {
        id: "t1",
        author: "user",
        text: "hello",
        origin: "web",
        createdAt: "2026-12-15T00:00:00.000Z",
      },
    });
    expect((await items(app))[0]!.delivery).toBeNull();
  });
});

const ask = {
  id: "evt-ask",
  occurredAt: "2026-12-15T00:00:00.000Z",
  userId: USER,
  schemaVersion: EVENT_SCHEMA_VERSION,
  type: "ask.budget_category",
  payload: {
    questionId: "q1",
    kind: "budget_category",
    subjectRef: "anomaly:a1",
    options: [
      { value: "food", labelKey: "Eating out and coffee" },
      { value: "fun", labelKey: "Fun", label: "Entertainment" },
    ],
    expiresAt: "2026-12-16T00:00:00.000Z",
    params: {},
  },
} as unknown as EventEnvelope;

describe("question messages over a linked Telegram chat", () => {
  const CHAT = "5151";
  let clock: SimClock;
  let fake: WebhookTelegramFake;
  let app: ReturnType<typeof createApp>;
  let links: InMemoryChannelLinkStore;
  let hookPath: string;

  const tap = async (data: string) => {
    fake.tapButton(CHAT, 1, data);
    const res = await fetch(`${fake.url}/bot${fake.token}/getUpdates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const updates = ((await res.json()) as { result: unknown[] }).result;
    return app.inject({
      method: "POST",
      url: hookPath,
      headers: { "x-telegram-bot-api-secret-token": fake.webhookSecretToken! },
      payload: updates.at(-1) as object,
    });
  };

  beforeEach(async () => {
    clock = new SimClock("2026-12-15T00:00:00.000Z");
    links = new InMemoryChannelLinkStore();
    fake = new WebhookTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
    await fake.start();
    const service = createTelegramBotService({
      store: new InMemoryBotStore(),
      links,
      secretKey: Buffer.alloc(32, 5),
      telegramBaseUrl: fake.url,
      publicBaseUrl: "https://notify.example.test",
      clock,
      locale: "en",
      publish: async () => {},
    });
    app = createApp(config, {
      telegramBots: service,
      now: () => clock.now(),
      publish: async () => {},
    });
    await app.inject({
      method: "POST",
      url: "/channels/telegram",
      headers: { "x-user-id": USER },
      payload: { botToken: fake.token, botUsername: "fake_bot" },
    });
    hookPath = new URL(fake.webhookUrl!).pathname;
    links.add({ userId: USER, channel: "telegram", externalId: CHAT });
  });
  afterEach(async () => {
    await app.close();
    await fake.stop();
  });

  it("shows telegram as the delivery, the literal option labels and no answer yet", async () => {
    await app.onAsk(ask);
    const [item] = await items(app);
    expect(item!.delivery).toBe("telegram");
    expect(item!.question!.options.map((o) => o.label)).toEqual([
      "Eating out and coffee",
      "Entertainment",
    ]);
    expect(item!.answer).toBeNull();
  });

  it("shows the answered value, its label and the channel of a chat answer", async () => {
    await app.onAsk(ask);
    await tap("q1:food");
    const question = (await items(app)).find((i) => i.question)!;
    expect(question.answer).toMatchObject({
      value: "food",
      label: "Eating out and coffee",
      channel: "telegram",
    });
  });

  it("shows inbox only when the user has no linked chat", async () => {
    links.remove(USER, "telegram");
    await app.onAsk(ask);
    expect((await items(app))[0]!.delivery).toBe("inbox");
  });
});

describe("answer from the web", () => {
  it("records the value, the label and the web channel on the question item", async () => {
    const questionStore = new InMemoryQuestionStore();
    const inbox = new InMemoryInbox();
    await questionStore.create({
      userId: USER,
      question: {
        id: "q9",
        sourceService: "budget",
        kind: "budget_category",
        options: [{ value: "fun", labelKey: "Fun", label: "Entertainment" }],
        expiresAt: "2026-12-16T00:00:00.000Z",
        state: "delivered",
      },
    });
    await inbox.add(USER, {
      message: message({ id: "question-q9", class: "question", sourceService: "budget" }),
      pendingDigest: false,
    });
    const app = createApp(config, { inbox, questionStore, now: () => NOW });
    const res = await app.inject({
      method: "POST",
      url: "/questions/answer",
      headers: { "x-user-id": USER },
      payload: { questionId: "q9", value: "fun" },
    });
    expect(res.statusCode).toBe(200);
    const item = (await items(app)).find((i) => i.id === "question-q9")!;
    expect(item.answer).toMatchObject({ value: "fun", label: "Entertainment", channel: "web" });
  });
});

describe("option labels", () => {
  async function labelsFor(options: { value: string; labelKey: string; label?: string }[]) {
    const questionStore = new InMemoryQuestionStore();
    const inbox = new InMemoryInbox();
    await questionStore.create({
      userId: USER,
      question: {
        id: "q2",
        sourceService: "budget",
        kind: "budget_category",
        options,
        expiresAt: "2026-12-16T00:00:00.000Z",
        state: "delivered",
      },
    });
    await inbox.add(USER, {
      message: message({ id: "question-q2", class: "question", sourceService: "budget" }),
      pendingDigest: false,
    });
    const app = createApp(config, { inbox, questionStore });
    return (await items(app))[0]!.question!.options.map((o) => o.label);
  }

  it("prefers the literal label, then a locale key, then the text itself", async () => {
    expect(
      await labelsFor([
        { value: "a", labelKey: "Food", label: "Ăn uống" },
        { value: "b", labelKey: "notify.question.other" },
        { value: "c", labelKey: "Transport" },
      ]),
    ).toEqual([
      "Ăn uống",
      renderMessage({ key: "notify.question.other", params: {} }, config.uiLanguage),
      "Transport",
    ]);
  });
});
