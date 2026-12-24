/** The dev runner sends what notify held in quiet hours once their time passes (#1476). */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { sendJson, SimClock, TelegramFake, type RouteContext } from "@my-wife/test-kit";
import { mountNoticeTick, startAll, type Runner } from "../src/runner";

const CHAT = "5151";
const MIN = 60_000;

class WebhookTelegramFake extends TelegramFake {
  webhookUrl = "";
  secretToken = "";

  protected override async handle(ctx: RouteContext): Promise<void> {
    if (ctx.url.pathname === `/bot${this.token}/setWebhook`) {
      this.webhookUrl = String(ctx.body?.url);
      this.secretToken = String(ctx.body?.secret_token);
      return sendJson(ctx.res, 200, { ok: true, result: true });
    }
    return super.handle(ctx);
  }
}

let runner: Runner | undefined;
let telegram: WebhookTelegramFake | undefined;
afterEach(async () => {
  await runner?.stop();
  await telegram?.stop();
});

describe("messages held by quiet hours in the dev runner", () => {
  it("sends the held question after quiet hours and the held reminder in the digest", async () => {
    // 23:10 local (UTC+7): inside the default quiet hours.
    const clock = new SimClock("2026-11-23T16:10:00.000Z");
    const now = () => clock.now();
    telegram = new WebhookTelegramFake({ token: "123456:fake", clock });
    await telegram.start();
    const config = loadConfig({
      SESSION_SECRET: "x".repeat(32),
      LOG_LEVEL: "silent",
      UI_LANGUAGE: "en",
    });
    runner = await startAll(config, {
      ephemeralPorts: true,
      notify: { telegramBaseUrl: telegram.url, now },
      schedule: { now, publish: () => {} },
    });
    const { notify } = runner.urls;
    const call = async (url: string, payload: object, headers: Record<string, string> = {}) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-id": "u1", ...headers },
        body: JSON.stringify(payload),
      });
      expect(res.ok).toBe(true);
    };
    await call(`${notify}/channels/telegram`, {
      botToken: telegram.token,
      botUsername: "fake_bot",
    });
    telegram.injectText(CHAT, "/start");
    const res = await fetch(`${telegram.url}/bot${telegram.token}/getUpdates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const updates = ((await res.json()) as { result: object[] }).result;
    await call(
      `${notify}${new URL(telegram.webhookUrl).pathname.replace("/api/notify", "")}`,
      updates.at(-1)!,
      { "x-telegram-bot-api-secret-token": telegram.secretToken },
    );
    await call(`${notify}/channels/telegram/confirm`, {
      code: /\b\d{6}\b/.exec(telegram.lastBotMessage(CHAT)!.text)![0],
    });

    const lastId = () => telegram!.lastBotMessage(CHAT)!.id;
    const linked = lastId();
    const envelope = { occurredAt: now().toISOString(), userId: "u1", schemaVersion: 1 };
    await runner.publish({
      ...envelope,
      id: "reminder-1",
      type: "routine.reminder_due",
      payload: {
        routine: "meal",
        dueAt: now().toISOString(),
        messageKey: "routine.late_night_reminder",
        params: {},
      },
    } as EventEnvelope);
    await runner.publish({
      ...envelope,
      id: "ask-1",
      type: "ask.budget_category",
      payload: {
        questionId: "q1",
        kind: "budget_category",
        subjectRef: "anomaly:a1",
        options: [{ value: "food", labelKey: "notify.option.food" }],
        expiresAt: "2026-11-25T00:00:00.000Z",
        params: {},
      },
    } as EventEnvelope);
    mountNoticeTick(runner, clock, MIN, (err) => {
      throw err;
    });
    await clock.advanceBy(60 * MIN); // 00:10, still quiet
    expect(lastId()).toBe(linked);
    await clock.advanceBy(381 * MIN); // 06:31
    expect(telegram.lastBotMessage(CHAT)!.buttons).toHaveLength(1);
    await clock.advanceBy(30 * MIN); // 07:01, the morning digest
    expect(telegram.lastBotMessage(CHAT)!.text).toMatch(/^23:10 /);
  });
});
