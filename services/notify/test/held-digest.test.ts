/** Messages held by quiet hours reach the chat in one digest (#1470, spec 31 acceptance 1). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { EVENT_SCHEMA_VERSION, type EventEnvelope, type OutboundMessage } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import type { TelegramBotService } from "../src/channels/telegram-bots";
import { InMemoryInbox, type DispatchSettings } from "../src/dispatch/dispatcher";
import { renderMessage } from "../src/i18n";
import { InMemoryHeldStore } from "../src/reminders/held-store";

const START = "2026-11-23T05:00:00.000Z"; // 12:00 in Ho Chi Minh City
/** `HH:MM` local on 2026-11-`day` (UTC+7). */
const local = (day: number, time: string) =>
  new Date(`2026-11-${day}T${time}:00+07:00`).toISOString();

let clock: SimClock;
let held: InMemoryHeldStore;
let inbox: InMemoryInbox;
let sent: OutboundMessage[];
let failures: number;
let attempts: number;
let linked: boolean;
let settings: DispatchSettings;
let published: EventEnvelope[];
let app: ReturnType<typeof createApp>;

function start() {
  inbox = new InMemoryInbox();
  const telegramBots = {
    linkedChatId: async () => (linked ? "1" : undefined),
    deliver: async (_userId: string, message: OutboundMessage) => {
      if (!linked) return false;
      attempts += 1;
      if (failures > 0) {
        failures -= 1;
        throw new Error("chat is down");
      }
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
    userLocale: async () => "en",
    dispatchSettings: { get: async () => settings },
    publish: async (event) => void published.push(event),
  });
}

beforeEach(() => {
  clock = new SimClock(START);
  held = new InMemoryHeldStore();
  sent = [];
  published = [];
  failures = 0;
  attempts = 0;
  linked = true;
  settings = {
    quietHours: { from: "23:00", to: "06:30" },
    timeZone: "Asia/Ho_Chi_Minh",
    morningDigestTime: "07:00",
    eveningDigestTime: "21:00",
    deliveryRetries: 1,
  };
  start();
});
afterEach(async () => {
  await app.close();
});

const reminder = (
  id: string,
  messageKey = "routine.late_night_reminder",
  params: Record<string, string | number> = {},
) =>
  ({
    id,
    type: "routine.reminder_due",
    occurredAt: clock.now().toISOString(),
    userId: "u1",
    schemaVersion: EVENT_SCHEMA_VERSION,
    payload: { routine: "meal", dueAt: clock.now().toISOString(), messageKey, params },
  }) as unknown as EventEnvelope;

const lateText = renderMessage({ key: "routine.late_night_reminder", params: {} }, "en");
const bedParams = { minutes: 0, bedtime: "23:00" };
const bedText = renderMessage({ key: "routine.bedtime_now_reminder", params: bedParams }, "en");

const chatText = () => sent.map((m) => renderMessage(m.message, m.locale));
const at = async (day: number, time: string) => {
  await clock.advanceTo(local(day, time));
  await app.runNoticeRetries();
};
const holdAt = async (day: number, time: string, id = `r-${day}-${time}`) => {
  await clock.advanceTo(local(day, time));
  await app.onScheduleNotice(reminder(id));
};

describe("the digest of messages held by quiet hours", () => {
  it("sends one message at the morning digest time, each line with its local time", async () => {
    await holdAt(23, "23:10");
    await clock.advanceTo(local(24, "02:00"));
    await app.onScheduleNotice(reminder("bed", "routine.bedtime_now_reminder", bedParams));
    await at(24, "02:01");
    await at(24, "06:45");
    expect(sent).toEqual([]);
    await at(24, "07:00");
    expect(chatText()).toEqual([`23:10 ${lateText}\n02:00 ${bedText}`]);
    await at(24, "07:01");
    await at(24, "21:00");
    expect(sent).toHaveLength(1);
    expect(await inbox.pending("u1")).toEqual([]);
    expect(await inbox.list("u1")).toHaveLength(2);
    expect(published).toEqual([
      expect.objectContaining({
        type: "digest.sent",
        userId: "u1",
        payload: { digest: "morning", itemCount: 2 },
      }),
    ]);
  });

  it("waits for the end of quiet hours when they still run at the digest time", async () => {
    settings.morningDigestTime = "06:00";
    await holdAt(23, "23:10");
    await holdAt(24, "06:10");
    await at(24, "06:15");
    expect(sent).toEqual([]);
    await at(24, "06:30");
    expect(chatText()).toEqual([`23:10 ${lateText}\n06:10 ${lateText}`]);
  });

  it("sends a daytime hold with the next digest", async () => {
    settings.quietHours = { from: "13:00", to: "14:00" };
    await holdAt(23, "13:30");
    await at(23, "14:00");
    await at(23, "20:59");
    expect(sent).toEqual([]);
    await at(23, "21:00");
    expect(chatText()).toEqual([`13:30 ${lateText}`]);
    expect(published[0]?.payload).toEqual({ digest: "evening", itemCount: 1 });
  });

  it("sends a missed digest late", async () => {
    await holdAt(23, "23:10");
    await at(24, "10:00");
    expect(sent).toHaveLength(1);
  });

  it("keeps the pending messages over a restart", async () => {
    await holdAt(23, "23:10");
    await app.close();
    start();
    await at(24, "07:00");
    expect(chatText()).toEqual([`23:10 ${lateText}`]);
  });

  it("includes a retry that fell due in quiet hours", async () => {
    await clock.advanceTo(local(23, "22:59"));
    failures = 1;
    await app.onScheduleNotice(reminder("lunch"));
    await at(23, "23:05");
    await at(24, "07:00");
    expect(chatText()).toEqual([`22:59 ${lateText}`]);
  });

  it("sends nothing when nothing is held", async () => {
    await at(24, "07:00");
    expect(sent).toEqual([]);
    expect(published).toEqual([]);
  });

  it("marks a held message digested at once with no linked chat", async () => {
    linked = false;
    await holdAt(23, "23:10");
    expect(await inbox.pending("u1")).toEqual([]);
    linked = true;
    await at(24, "07:00");
    expect(sent).toEqual([]);
    expect(await inbox.list("u1")).toHaveLength(1);
  });

  it("retries a failed digest with a backoff", async () => {
    await holdAt(23, "23:10");
    failures = 1;
    await at(24, "07:00");
    await app.runNoticeRetries();
    expect(attempts).toBe(1);
    expect(await inbox.pending("u1")).toHaveLength(1);
    await clock.advanceBy(30_000);
    await app.runNoticeRetries();
    expect(chatText()).toEqual([`23:10 ${lateText}`]);
    expect(await inbox.pending("u1")).toEqual([]);
  });

  it("leaves the messages for the next digest after notify.delivery_retries", async () => {
    await holdAt(23, "23:10");
    failures = 2;
    await at(24, "07:00");
    await at(24, "07:01");
    await at(24, "07:30");
    await at(24, "20:59");
    expect(attempts).toBe(2);
    expect(published).toEqual([
      expect.objectContaining({
        type: "notify.delivery_failed",
        userId: "u1",
        payload: expect.objectContaining({ channel: "telegram", attempts: 2 }),
      }),
    ]);
    await at(24, "21:00");
    expect(chatText()).toEqual([`23:10 ${lateText}`]);
  });

  it("does not retry inside quiet hours", async () => {
    await holdAt(23, "23:10");
    failures = 1;
    await at(24, "07:00");
    settings.quietHours = { from: "07:00", to: "09:00" };
    await at(24, "08:59");
    expect(attempts).toBe(1);
    await at(24, "09:00");
    expect(sent).toHaveLength(1);
  });

  it("splits only past the channel length limit and resends no accepted part", async () => {
    await clock.advanceTo(local(23, "23:10"));
    for (let i = 0; i < 80; i++) await app.onScheduleNotice(reminder(`r${i}`));
    let calls = 0;
    const list = sent;
    // The second part is refused once.
    list.push = (...items) => {
      calls += 1;
      const size = Array.prototype.push.apply(list, items);
      if (calls === 1) failures = 1;
      return size;
    };
    await at(24, "07:00");
    await clock.advanceBy(30_000);
    await app.runNoticeRetries();
    const lines = chatText().flatMap((text) => text.split("\n"));
    expect(lines).toHaveLength(80);
    expect(sent.length).toBeGreaterThan(1);
    for (const text of chatText()) expect(text.length).toBeLessThanOrEqual(4096);
  });
});
