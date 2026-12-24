import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { ActionItemReport } from "@my-wife/contracts";
import { createActionItemService, createApp, InMemoryInbox } from "../src";
import type { TelegramBotService } from "../src/channels/telegram-bots";

const DAY = new Date("2026-12-16T03:00:00.000Z"); // 10:00 local
const NIGHT = new Date("2026-12-16T18:00:00.000Z"); // 01:00 local, inside quiet hours

const problem = (
  provider: "google" | "apple",
  kind: "failed" | "mismatch" = "failed",
): ActionItemReport => ({
  kind: "channel_unhealthy",
  ownerService: "sync",
  ref: `calendar:${provider}`,
  title: {
    key: `sync.calendar.action.${kind}`,
    params: kind === "failed" ? { provider } : { provider, count: 2 },
  },
  dueAt: null,
  link: "/schedule/calendar",
});

/** The linked chat takes the message, refuses it, or there is none. */
function setup(now = DAY, chat: "takes" | "refuses" | "unlinked" = "takes") {
  const sent: string[] = [];
  const link = { chat };
  const telegramBots = {
    linkedChatId: async () => (link.chat === "unlinked" ? undefined : "chat"),
    deliver: async (_userId: string, message: { id: string }) => {
      if (link.chat === "refuses") throw new Error("chat refused");
      if (link.chat === "unlinked") return false;
      sent.push(message.id);
      return true;
    },
    onLinkedUpdate: () => {},
  } as unknown as TelegramBotService;
  const clock = { now };
  const inbox = new InMemoryInbox();
  const digests: ActionItemReport[][] = [];
  const actionItems = createActionItemService({
    now: () => clock.now,
    settings: { get: async () => ({}) },
    sendDigest: async (_u, items) => void digests.push(items),
  });
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    actionItems,
    inbox,
    telegramBots,
    now: () => clock.now,
  });
  const put = async (items: ActionItemReport[]) => {
    const res = await app.inject({
      method: "PUT",
      url: "/action-items",
      headers: { "x-user-id": "u1" },
      payload: { ownerService: "sync", items },
    });
    expect(res.statusCode).toBe(200);
  };
  return { app, put, inbox, clock, actionItems, digests, sent, link };
}

describe("a calendar problem reaches Messages", () => {
  it("once per problem, and again only after it was fixed", async () => {
    const t = setup();
    await t.put([problem("google")]);
    await t.put([problem("google")]);
    await t.put([problem("google", "mismatch")]);
    let entries = await t.inbox.list("u1");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.message).toMatchObject({
      sourceService: "sync",
      class: "timed",
      message: { key: "sync.calendar.action.failed", params: { provider: "Google" } },
    });
    await t.put([]);
    t.clock.now = new Date(DAY.getTime() + 60_000);
    await t.put([problem("google", "mismatch")]);
    entries = await t.inbox.list("u1");
    expect(entries).toHaveLength(2);
    expect(entries[1]!.message.message).toEqual({
      key: "sync.calendar.action.mismatch",
      params: { provider: "Google", count: 2 },
    });
  });

  it("counts as a mention, so the digest does not repeat it", async () => {
    const t = setup();
    await t.put([problem("apple")]);
    expect(await t.actionItems.runDigest("u1")).toBe(0);
  });

  it("in quiet hours is only listed; the next digest mentions it", async () => {
    const t = setup(NIGHT);
    await t.put([problem("apple")]);
    expect(await t.inbox.list("u1")).toHaveLength(1);
    expect((await t.actionItems.view("u1")).items[0]).toMatchObject({
      messagedAt: null,
      inNextDigest: true,
    });
  });

  it.each(["unlinked", "refuses"] as const)(
    "is not a mention when the chat is %s, and is not announced again",
    async (chat) => {
      const t = setup(DAY, chat);
      await t.put([problem("apple")]);
      expect((await t.actionItems.view("u1")).items[0]).toMatchObject({
        messagedAt: null,
        inNextDigest: true,
      });

      // The next report of the same problem is not a new item: nothing is added or pushed.
      t.link.chat = "takes";
      await t.put([problem("apple")]);
      expect(await t.inbox.list("u1")).toHaveLength(1);
      expect(t.sent).toEqual([]);

      // The next digest is what names it.
      expect(await t.actionItems.runDigest("u1")).toBe(1);
      expect(t.digests.map((d) => d.map((i) => i.ref))).toEqual([["calendar:apple"]]);
      await t.app.close();
    },
  );

  it("sends nothing for a calendar that is only not connected", async () => {
    const t = setup();
    await t.put([{ ...problem("apple"), kind: "calendar_not_connected" }]);
    expect(await t.inbox.list("u1")).toEqual([]);
  });
});
