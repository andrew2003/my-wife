/** The dev runner hands routine reminders and the weekly review to notify, as the bus does. */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { sendJson, SimClock, TelegramFake, type RouteContext } from "@my-wife/test-kit";
import { mountSleepJob, startAll, type Runner } from "../src/runner";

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

describe("routine reminders and the weekly review in the dev runner", () => {
  it("sends each to the linked chat", async () => {
    // 22:00 local (UTC+7), before the 22:45 bedtime reminder.
    const clock = new SimClock("2026-11-23T15:00:00.000Z");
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
    const { notify, schedule } = runner.urls;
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

    await call(`${schedule}/weeks`, { firstDay: "2026-11-23" });
    mountSleepJob(runner, clock, MIN);
    await clock.advanceBy(46 * MIN);
    expect(telegram.lastBotMessage(CHAT)!.text).toBe(
      "Bedtime is at 23:00, 15 minutes from now. Time to wrap up.",
    );

    await runner.publish({
      id: "review-ready-w1",
      type: "review.ready",
      occurredAt: now().toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { weekId: "w1", firstDay: "2026-11-16" },
    } as EventEnvelope);
    expect(telegram.lastBotMessage(CHAT)!.text).toContain("week of Nov 16");
  });
});
