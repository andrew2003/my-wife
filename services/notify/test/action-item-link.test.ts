import { describe, expect, it } from "vitest";
import { OutboundMessageSchema, SETTINGS, type OutboundMessage } from "@my-wife/contracts";
import { createActionItemService } from "../src/action-items/action-item-service";
import { markMessagedOnDelivery } from "../src/action-items/messaged-on-delivery";
import { createDispatcher, InMemoryInbox } from "../src/dispatch/dispatcher";
import { InMemoryQuestionStore, QuestionService } from "../src/questions/question-service";

const USER = "u1";
const NOW = new Date("2026-11-03T01:00:00Z");

function setup() {
  const service = createActionItemService({
    now: () => NOW,
    settings: { get: async () => ({}) },
    sendDigest: async () => {},
  });
  return service;
}

const report = {
  kind: "transaction_unassigned" as const,
  ownerService: "budget" as const,
  ref: "t1",
  title: { key: "todo.transaction_unassigned", params: {} },
  dueAt: null,
  link: "/budget",
};

function message(over: Partial<OutboundMessage> = {}): OutboundMessage {
  return {
    id: "m1",
    class: "timed",
    message: { key: "notify.test_message", params: {} },
    locale: "en",
    sourceService: "budget",
    isWakeUp: false,
    createdAt: NOW.toISOString(),
    actionItem: { kind: "transaction_unassigned", ref: "t1" },
    ...over,
  };
}

async function messagedAt(service: ReturnType<typeof setup>) {
  return (await service.view(USER)).items.map((i) => i.messagedAt);
}

describe("contract", () => {
  it("accepts an optional action item link on a message", () => {
    expect(OutboundMessageSchema.safeParse(message()).success).toBe(true);
    expect(OutboundMessageSchema.safeParse(message({ actionItem: undefined })).success).toBe(true);
    expect(
      OutboundMessageSchema.safeParse(message({ actionItem: { kind: "nope" as never, ref: "x" } }))
        .success,
    ).toBe(false);
  });
});

describe("messagedAt on delivery", () => {
  it("stamps the item when the dispatcher delivers a message that names it", async () => {
    const service = setup();
    await service.sync(USER, "budget", [report]);
    const dispatcher = createDispatcher({
      now: () => NOW,
      settings: {
        get: async () => ({
          quietHours: SETTINGS["notify.quiet_hours"].default,
          timeZone: "Asia/Ho_Chi_Minh",
        }),
      },
      inbox: new InMemoryInbox(),
      deliver: async () => {},
      deliverDigest: async () => {},
      publish: async () => {},
      onDelivered: markMessagedOnDelivery(service),
    });
    await dispatcher.send(USER, message());
    expect(await messagedAt(service)).toEqual([NOW.toISOString()]);
  });

  it.each([
    ["has no action item", { actionItem: undefined }],
    ["names another item", { actionItem: { kind: "transaction_unassigned" as const, ref: "zz" } }],
    ["comes from another service", { sourceService: "rules" as const }],
  ])("does not stamp when the message %s", async (_name, over) => {
    const service = setup();
    await service.sync(USER, "budget", [report]);
    await markMessagedOnDelivery(service)(USER, message(over));
    expect(await messagedAt(service)).toEqual([null]);
  });

  it("does not stamp when delivery fails or the message is held for a digest", async () => {
    const service = setup();
    await service.sync(USER, "budget", [report]);
    let fail = true;
    const dispatcher = createDispatcher({
      now: () => NOW,
      settings: {
        get: async () => ({
          quietHours: SETTINGS["notify.quiet_hours"].default,
          timeZone: "Asia/Ho_Chi_Minh",
        }),
      },
      inbox: new InMemoryInbox(),
      deliver: async () => {
        if (fail) throw new Error("down");
      },
      deliverDigest: async () => {},
      publish: async () => {},
      onDelivered: markMessagedOnDelivery(service),
    });
    await dispatcher.send(USER, message());
    expect(await messagedAt(service)).toEqual([null]);
    fail = false;
    await dispatcher.send(USER, message({ id: "m2", class: "digest" }));
    expect(await messagedAt(service)).toEqual([null]);
  });

  it("stamps the item when a question that names it reaches the chat, not the inbox only", async () => {
    const service = setup();
    await service.sync(USER, "budget", [report]);
    let chat = true;
    const questions = new QuestionService({
      store: new InMemoryQuestionStore(),
      clock: { now: () => NOW },
      defaultLocale: "en",
      publish: async () => {},
      deliver: async () => {
        if (!chat) throw new Error("no linked chat channel");
      },
      onDelivered: markMessagedOnDelivery(service),
    });
    const ask = (id: string) => ({
      id: `e-${id}`,
      type: "ask.budget_category",
      occurredAt: NOW.toISOString(),
      userId: USER,
      schemaVersion: 1,
      payload: {
        questionId: id,
        kind: "budget_category",
        subjectRef: "transaction:t1",
        options: [{ value: "food", labelKey: "category.food" }],
        expiresAt: "2026-11-04T00:00:00.000Z",
        actionItem: { kind: "transaction_unassigned", ref: "t1" },
      },
    });
    chat = false;
    await questions.handleEvent(ask("q1"));
    expect(await messagedAt(service)).toEqual([null]);
    chat = true;
    await questions.handleEvent(ask("q2"));
    expect(await messagedAt(service)).toEqual([NOW.toISOString()]);
  });

  it("keeps the item out of the next digest once it was messaged", async () => {
    const service = setup();
    await service.sync(USER, "budget", [report]);
    await markMessagedOnDelivery(service)(USER, message());
    const view = await service.view(USER);
    expect(view.items[0]?.inNextDigest).toBe(false);
    expect(view.nextDigest).toBeNull();
  });
});
