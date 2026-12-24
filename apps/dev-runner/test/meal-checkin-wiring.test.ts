/** The dev runner asks a meal check-in through notify and hands the tap back to schedule. */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { sendJson, TelegramFake, type RouteContext } from "@my-wife/test-kit";
import { startAll, type Runner } from "../src/runner";

const CHAT = "5151";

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

describe("meal check-in button in the dev runner", () => {
  it("delivers the button, records the tap and raises no fault", async () => {
    // 11:31 local (UTC+7), inside the lunch window.
    let current = new Date("2026-11-23T04:31:00.000Z");
    const now = () => current;
    const events: EventEnvelope[] = [];
    telegram = new WebhookTelegramFake({ token: "123456:fake", clock: { now } });
    await telegram.start();
    const config = loadConfig({
      SESSION_SECRET: "x".repeat(32),
      LOG_LEVEL: "silent",
      UI_LANGUAGE: "en",
    });
    runner = await startAll(config, {
      ephemeralPorts: true,
      notify: { telegramBaseUrl: telegram.url, now },
      schedule: {
        now,
        readSettings: async () => ({
          "routine.breakfast.level": "off",
          "routine.lunch.level": "commit",
        }),
        publish: (e) => void events.push(e),
      },
    });
    const call = async (url: string, payload: object, headers: Record<string, string> = {}) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-id": "u1", ...headers },
        body: JSON.stringify(payload),
      });
      expect(res.ok).toBe(true);
      return res.json() as Promise<{ data: Record<string, unknown> }>;
    };
    const webhook = async () => {
      const res = await fetch(`${telegram!.url}/bot${telegram!.token}/getUpdates`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const updates = ((await res.json()) as { result: object[] }).result;
      await call(
        `${runner!.urls.notify}${new URL(telegram!.webhookUrl).pathname.replace("/api/notify", "")}`,
        updates.at(-1)!,
        { "x-telegram-bot-api-secret-token": telegram!.secretToken },
      );
    };
    const { notify, schedule } = runner.urls;
    await call(`${notify}/channels/telegram`, {
      botToken: telegram.token,
      botUsername: "fake_bot",
    });
    telegram.injectText(CHAT, "/start");
    await webhook();
    const code = /\b\d{6}\b/.exec(telegram.lastBotMessage(CHAT)!.text)![0];
    await call(`${notify}/channels/telegram/confirm`, { code });
    await call(`${schedule}/weeks`, { firstDay: "2026-11-23" });

    await call(`${schedule}/jobs/routines`, {});
    await expect.poll(() => telegram!.lastBotMessage(CHAT)!.buttons.length).toBe(1);
    const message = telegram.lastBotMessage(CHAT)!;
    expect(message.buttons[0]!.label).toBe("I have eaten");
    current = new Date("2026-11-23T04:40:00.000Z");
    telegram.tapButton(CHAT, message.id, message.buttons[0]!.value);
    await webhook();

    await expect
      .poll(() => telegram!.lastBotMessage(CHAT)!.text)
      .toBe("Recorded your check-in at 11:40, on time.");
    // Past the window and its grace.
    current = new Date("2026-11-23T08:00:00.000Z");
    await call(`${schedule}/jobs/routines`, {});
    expect(events.map((e) => e.type)).toContain("routine.checkin_recorded");
    expect(events.map((e) => e.type)).not.toContain("routine.late_detected");
  });
});
