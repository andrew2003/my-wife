/** Routine reminders and the weekly review reach the linked chat (#1385). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  EVENT_SCHEMA_VERSION,
  type EventEnvelope,
  type Locale,
  type OutboundMessage,
} from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import type { TelegramBotService } from "../src/channels/telegram-bots";
import { consumeNotifyEvents, NOTIFY_SUBJECTS } from "../src/consumer";
import { InMemoryInbox, type DispatchSettings } from "../src/dispatch/dispatcher";
import { renderMessage } from "../src/i18n";
import { InMemoryHeldStore } from "../src/reminders/held-store";

const START = "2026-11-23T05:00:00.000Z"; // 12:00 in Ho Chi Minh City
let clock = new SimClock(START);

const envelope = (id: string, type: string, payload: unknown): EventEnvelope =>
  ({
    id,
    type,
    occurredAt: clock.now().toISOString(),
    userId: "u1",
    schemaVersion: EVENT_SCHEMA_VERSION,
    payload,
  }) as unknown as EventEnvelope;

const reminder = (messageKey: string, params: Record<string, string | number> = {}) =>
  envelope(`reminder-${messageKey}`, "routine.reminder_due", {
    routine: "meal",
    dueAt: clock.now().toISOString(),
    messageKey,
    params,
  });

const lunch = () =>
  reminder("routine.meal_reminder.lunch", { from: "11:30", to: "13:30", minutes: 30 });

const review = () =>
  envelope("review-ready-w1", "review.ready", { weekId: "w1", firstDay: "2026-11-16" });

let inbox: InMemoryInbox;
let held: InMemoryHeldStore;
let sent: OutboundMessage[];
let failing: boolean;
let linked: boolean;
let locale: Locale;
let settings: DispatchSettings;
let published: EventEnvelope[];
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  clock = new SimClock(START);
  inbox = new InMemoryInbox();
  held = new InMemoryHeldStore();
  sent = [];
  published = [];
  failing = false;
  linked = true;
  locale = "en";
  settings = {
    quietHours: { from: "23:00", to: "06:30" },
    timeZone: "Asia/Ho_Chi_Minh",
    deliveryRetries: 1,
  };
  const telegramBots = {
    linkedChatId: async () => (linked ? "1" : undefined),
    deliver: async (_userId: string, message: OutboundMessage) => {
      if (!linked) return false;
      if (failing) throw new Error("chat is down");
      sent.push(message);
      return true;
    },
    onLinkedUpdate: () => {},
  } as unknown as TelegramBotService;
  app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    inbox,
    heldMessages: held,
    telegramBots,
    now: () => clock.now(),
    userLocale: async () => locale,
    dispatchSettings: { get: async () => settings },
    publish: async (event) => void published.push(event),
  });
});
afterEach(async () => {
  await app.close();
});

const chatText = () => sent.map((m) => renderMessage(m.message, m.locale));

describe("routine.reminder_due and review.ready reach the chat", () => {
  it("sends one reminder in the user's locale and lists it in Messages", async () => {
    locale = "vi";
    await app.onScheduleNotice(lunch());
    expect(chatText()).toEqual([
      "Đến giờ ăn trưa rồi (11:30 - 13:30). Bạn dành 30 phút để ăn nhé.",
    ]);
    const res = await app.inject({ url: "/inbox", headers: { "x-user-id": "u1" } });
    expect(res.json().data.items).toEqual([
      expect.objectContaining({ author: "bot", text: chatText()[0], topic: "routine" }),
    ]);
  });

  it("sends the weekly review notice with the week's first day", async () => {
    await app.onScheduleNotice(review());
    expect(chatText()).toEqual([
      "Your weekly review for the week of Nov 16 is ready. Open the schedule to read it.",
    ]);
    locale = "vi";
    await app.onScheduleNotice({ ...review(), id: "review-ready-w2" });
    expect(chatText()[1]).toBe(
      "Bản tổng kết tuần bắt đầu ngày 16/11 đã sẵn sàng. Bạn mở lịch để xem nhé.",
    );
  });

  it("sends an event delivered twice only once", async () => {
    await app.onScheduleNotice(lunch());
    await app.onScheduleNotice(lunch());
    expect(sent).toHaveLength(1);
    expect(await inbox.list("u1")).toHaveLength(1);
  });

  it.each([
    ["routine.meal_reminder.breakfast", { from: "06:30", to: "08:00", minutes: 20 }],
    ["routine.meal_reminder.lunch", { from: "11:30", to: "13:30", minutes: 30 }],
    ["routine.meal_reminder.dinner", { from: "18:00", to: "20:00", minutes: 30 }],
    ["routine.meal_break.breakfast", { minutes: 20 }],
    ["routine.meal_break.lunch", { minutes: 30 }],
    ["routine.meal_break.dinner", { minutes: 30 }],
    ["routine.meal_break.breakfast_menu", { minutes: 20, dish: "pho" }],
    ["routine.meal_break.lunch_menu", { minutes: 30, dish: "pho" }],
    ["routine.meal_break.dinner_menu", { minutes: 30, dish: "pho" }],
    ["routine.bedtime_reminder", { minutes: 15, bedtime: "23:00" }],
    ["routine.bedtime_now_reminder", { minutes: 0, bedtime: "23:00" }],
    ["routine.late_night_reminder", {}],
  ] as const)("has vi and en text for %s", async (key, params) => {
    for (const language of ["en", "vi"] as const) {
      const text = renderMessage({ key, params }, language);
      expect(text).not.toBe(key);
      expect(text).not.toMatch(/[{}]/);
      if ("dish" in params) expect(text).toContain("pho");
    }
    expect(renderMessage({ key, params }, "vi")).not.toBe(renderMessage({ key, params }, "en"));
  });

  it("sends nothing for a message key it has no text for", async () => {
    await app.onScheduleNotice(reminder("routine.unheard_of"));
    expect(sent).toEqual([]);
    expect(await inbox.list("u1")).toEqual([]);
  });

  it("does not push to the chat in quiet hours, but lists it for the digest", async () => {
    await clock.advanceTo("2026-11-23T16:10:00.000Z"); // 23:10 local
    await app.onScheduleNotice(reminder("routine.late_night_reminder"));
    expect(sent).toEqual([]);
    expect(await inbox.pending("u1")).toHaveLength(1);
  });

  it("lists the message only when no chat is linked, without retrying", async () => {
    linked = false;
    await app.onScheduleNotice(lunch());
    linked = true;
    await clock.advanceBy(60 * 60_000);
    await app.runNoticeRetries();
    expect(sent).toEqual([]);
    expect(await inbox.list("u1")).toHaveLength(1);
  });

  it("retries a failed send, then delivers it once", async () => {
    failing = true;
    await app.onScheduleNotice(lunch());
    await app.onScheduleNotice(lunch());
    failing = false;
    await clock.advanceBy(30_000);
    await app.runNoticeRetries();
    await app.runNoticeRetries();
    expect(sent).toHaveLength(1);
    expect(published).toEqual([]);
  });

  it("does not retry into quiet hours; the message waits for the digest", async () => {
    await clock.advanceTo("2026-11-23T15:59:00.000Z"); // 22:59 local
    failing = true;
    await app.onScheduleNotice(lunch());
    failing = false;
    await clock.advanceTo("2026-11-23T16:05:00.000Z"); // 23:05 local
    await app.runNoticeRetries();
    expect(sent).toEqual([]);
    expect(await inbox.pending("u1")).toHaveLength(1);
    await clock.advanceTo("2026-11-24T00:00:00.000Z"); // 07:00 local
    await app.runNoticeRetries();
    // The morning digest, not a retry of the reminder.
    expect(chatText()).toEqual(["22:59 Lunch time (11:30 - 13:30). Take 30 minutes to eat."]);
    expect(published.map((e) => e.type)).toEqual(["digest.sent"]);
  });

  it("announces notify.delivery_failed after the user's retries", async () => {
    failing = true;
    await app.onScheduleNotice(lunch());
    await clock.advanceBy(30_000);
    await app.runNoticeRetries();
    expect(published).toEqual([
      expect.objectContaining({
        type: "notify.delivery_failed",
        userId: "u1",
        payload: { messageId: lunch().id, channel: "telegram", attempts: 2 },
      }),
    ]);
  });
});

describe("a notice the chat took is not sent again when recording it fails", () => {
  const unwritable = () => new Error("the message list cannot be written");
  const retryLater = async () => {
    await clock.advanceBy(60 * 60_000);
    await app.runNoticeRetries();
  };

  it("on the first send", async () => {
    vi.spyOn(inbox, "patch").mockRejectedValueOnce(unwritable());
    await app.onScheduleNotice(lunch());
    await retryLater();
    expect(sent).toHaveLength(1);
    expect(published).toEqual([]);
  });

  it("on a retry", async () => {
    failing = true;
    await app.onScheduleNotice(lunch());
    failing = false;
    vi.spyOn(inbox, "patch").mockRejectedValueOnce(unwritable());
    await retryLater();
    await retryLater();
    expect(sent).toHaveLength(1);
    expect(published).toEqual([]);
  });

  it.each([
    ["the message list", () => vi.spyOn(inbox, "markDigested")],
    ["the held record", () => vi.spyOn(held, "remove")],
  ])("in the digest of held messages, when writing %s fails", async (_name, spy) => {
    await clock.advanceTo("2026-11-23T16:10:00.000Z"); // 23:10 local
    await app.onScheduleNotice(lunch());
    const write = spy().mockRejectedValueOnce(unwritable()).mockRejectedValueOnce(unwritable());
    await clock.advanceTo("2026-11-24T00:00:00.000Z"); // 07:00 local
    await app.runNoticeRetries();
    await retryLater();
    await retryLater();
    expect(sent).toHaveLength(1);
    expect(published.map((e) => e.type)).toEqual(["digest.sent"]);
    // Recorded once the write works again.
    expect(write).toHaveBeenCalledTimes(3);
    expect(await inbox.pending("u1")).toEqual([]);
    expect(await held.list("u1")).toEqual([]);
  });
});

describe("the consumer", () => {
  it("takes both subjects from the stream and hands them to the handler", async () => {
    expect(NOTIFY_SUBJECTS).toEqual(
      expect.arrayContaining(["routine.reminder_due", "review.ready"]),
    );
    const handled: string[] = [];
    let acks = 0;
    const messages = (async function* () {
      for (const event of [lunch(), review()]) {
        yield {
          string: () => JSON.stringify(event),
          ack: () => void acks++,
          nak: () => {},
          term: () => {},
        };
      }
    })();
    await consumeNotifyEvents(
      messages,
      {
        onAsk: async () => {},
        onAnomalyResolved: async () => {},
        onPenaltyIssued: async () => {},
        onScheduleNotice: async (event) => void handled.push(event.type),
        onUserUpdated: async () => {},
      },
      { warn: () => {}, error: () => {} },
    );
    expect(handled).toEqual(["routine.reminder_due", "review.ready"]);
    expect(acks).toBe(2);
  });
});
