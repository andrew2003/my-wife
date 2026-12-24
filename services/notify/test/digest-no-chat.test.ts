/** A digest that reached no chat leaves its items unmentioned (#1416). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { ActionItemReport } from "@my-wife/contracts";
import { createApp } from "../src/app";
import {
  createActionItemService,
  InMemoryActionItemStore,
} from "../src/action-items/action-item-service";
import { buildTodoDigestMessage } from "../src/action-items/digest-message";
import type { DiscordBotService } from "../src/channels/discord-bots";
import type { TelegramBotService } from "../src/channels/telegram-bots";
import { InMemoryInbox } from "../src/dispatch/dispatcher";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "u1";
const NOW = new Date("2026-11-03T00:00:00Z");

const item: ActionItemReport = {
  kind: "penalty_due",
  ownerService: "rules",
  ref: "p1",
  title: { key: "todo.penalty_due", params: {} },
  dueAt: null,
  link: "/penalties",
};

/** A bot that has no chat linked (`false`), takes the message (`true`) or refuses it. */
function bot(outcome: boolean | "refused") {
  return {
    linkedChatId: async () => (outcome === false ? undefined : "chat"),
    deliver: async () => {
      if (outcome === "refused") throw new Error("chat refused");
      return outcome;
    },
    onLinkedUpdate: () => {},
  } as unknown as TelegramBotService;
}

async function setup(telegram?: boolean | "refused", discord?: boolean | "refused") {
  const inbox = new InMemoryInbox();
  const app = createApp(config, {
    inbox,
    ...(telegram === undefined ? {} : { telegramBots: bot(telegram) }),
    ...(discord === undefined ? {} : { discordBots: bot(discord) as unknown as DiscordBotService }),
  });
  await app.ready();
  const service = createActionItemService({
    now: () => NOW,
    settings: { get: async () => ({}) },
    sendDigest: (userId, items, slot) =>
      app.deliverOutbound(userId, buildTodoDigestMessage(userId, items, "en", NOW, slot)),
  });
  await service.sync(USER, "rules", [item]);
  const messagedAt = async () => (await service.view(USER)).items.map((i) => i.messagedAt);
  return { app, inbox, service, messagedAt };
}

describe("digest that reaches no chat", () => {
  it.each([
    ["no chat channel wired", undefined, undefined],
    ["no linked chat", false, false],
  ] as const)("with %s, lists it in Messages and marks nothing", async (_name, t, d) => {
    const { app, inbox, service, messagedAt } = await setup(t, d);
    await service.runDigest(USER, "2026-11-03-morning");
    expect(await messagedAt()).toEqual([null]);
    expect(await inbox.list(USER)).toHaveLength(1);
    expect((await service.view(USER)).nextDigest?.itemCount).toBe(1);
    await app.close();
  });

  it("keeps the due reminder for the first digest after a chat is linked", async () => {
    let linked = false;
    const telegram = {
      linkedChatId: async () => (linked ? "chat" : undefined),
      deliver: async () => linked,
      onLinkedUpdate: () => {},
    } as unknown as TelegramBotService;
    const app = createApp(config, { inbox: new InMemoryInbox(), telegramBots: telegram });
    await app.ready();
    const store = new InMemoryActionItemStore();
    const sent: string[][] = [];
    const service = createActionItemService({
      now: () => NOW,
      settings: { get: async () => ({}) },
      store,
      sendDigest: (userId, items, slot) => {
        sent.push(items.map((i) => i.ref));
        return app.deliverOutbound(userId, buildTodoDigestMessage(userId, items, "en", NOW, slot));
      },
    });
    const dueSoon = new Date(NOW.getTime() + 60_000).toISOString();
    await service.sync(USER, "rules", [{ ...item, dueAt: dueSoon }]);

    await service.runDigest(USER, "2026-11-03-morning");
    expect(await store.list(USER)).toMatchObject([{ messaged: false, dueReminded: false }]);

    linked = true;
    await service.runDigest(USER, "2026-11-03-evening");
    expect(sent).toEqual([["p1"], ["p1"]]);
    expect(await store.list(USER)).toMatchObject([{ messaged: true, dueReminded: true }]);
    await app.close();
  });

  it("marks nothing when every linked chat refuses", async () => {
    const { app, service, messagedAt } = await setup("refused", "refused");
    await expect(service.runDigest(USER)).rejects.toThrow();
    expect(await messagedAt()).toEqual([null]);
    await app.close();
  });

  it.each([
    ["Telegram", true, false],
    ["Discord", false, true],
  ] as const)("marks the items when %s takes it", async (_name, t, d) => {
    const { app, service, messagedAt } = await setup(t, d);
    await service.runDigest(USER);
    expect(await messagedAt()).toEqual([NOW.toISOString()]);
    await app.close();
  });
});
