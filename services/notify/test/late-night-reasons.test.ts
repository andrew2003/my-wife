/**
 * The late-night reminder of `schedule` comes as a question whose buttons are the quick reasons
 * (spec 22 section 3, #1484). Quiet hours hold it like any other question.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { EVENT_SCHEMA_VERSION, type EventEnvelope, type OutboundMessage } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import type { TelegramBotService } from "../src/channels/telegram-bots";
import { InMemoryInbox } from "../src/dispatch/dispatcher";
import { optionLabel, renderMessage } from "../src/i18n";

const reasons = ["urgent_work", "cannot_sleep"].map((value) => ({
  value,
  labelKey: `routine.late_night.reason.${value}`,
}));

describe("late-night quick reasons", () => {
  it.each([
    ["en", ["Urgent work", "Cannot sleep"]],
    ["vi", ["Việc gấp", "Không ngủ được"]],
  ] as const)(
    "sends the reminder with its buttons after quiet hours (%s)",
    async (locale, labels) => {
      const clock = new SimClock("2026-11-23T16:10:00.000Z"); // 23:10 local
      const inbox = new InMemoryInbox();
      const sent: { message: OutboundMessage; labels: string[] }[] = [];
      const telegramBots = {
        linkedChatId: async () => "1",
        deliver: async (
          _userId: string,
          message: OutboundMessage,
          question?: { options: { labelKey: string }[] },
        ) => {
          sent.push({
            message,
            labels: (question?.options ?? []).map((o) => optionLabel(o, message.locale)),
          });
          return true;
        },
        onLinkedUpdate: () => {},
      } as unknown as TelegramBotService;
      const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
        inbox,
        telegramBots,
        now: () => clock.now(),
        userLocale: async () => locale,
        dispatchSettings: {
          get: async () => ({
            quietHours: { from: "23:00", to: "06:30" },
            timeZone: "Asia/Ho_Chi_Minh",
          }),
        },
      });

      await app.onAsk({
        id: "ask-late-night.2026-11-23.1.0123456789abcdef",
        type: "ask.routine_checkin",
        occurredAt: clock.now().toISOString(),
        userId: "u1",
        schemaVersion: EVENT_SCHEMA_VERSION,
        payload: {
          questionId: "late-night.2026-11-23.1.0123456789abcdef",
          kind: "routine_checkin",
          subjectRef: "routine:sleep:late_night",
          options: reasons,
          expiresAt: "2026-11-24T23:30:00.000Z",
          params: { messageKey: "routine.late_night_question", time: "23:10" },
        },
      } as EventEnvelope);

      const text = renderMessage(
        { key: "routine.late_night_question", params: { time: "23:10" } },
        locale,
      );
      expect(text).toContain("23:10");
      expect(sent).toEqual([]);
      expect((await inbox.list("u1")).map((e) => e.thread?.text)).toEqual([text]);

      clock.advanceTo("2026-11-23T23:30:00.000Z"); // 06:30
      await app.runNoticeRetries();

      expect(sent).toHaveLength(1);
      expect(renderMessage(sent[0]!.message.message, sent[0]!.message.locale)).toBe(text);
      expect(sent[0]!.labels).toEqual(labels);
    },
  );
});
