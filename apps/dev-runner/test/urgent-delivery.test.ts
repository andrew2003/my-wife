/** The dev runner's monitor sends its urgent messages through the running notify service. */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { sendJson, SimClock, TelegramFake, type RouteContext } from "@my-wife/test-kit";
import { startAll, type Runner } from "../src/runner";

const CHAT = "5151";
const GAP = SETTINGS["monitor.heartbeat_missing_seconds"].default;
const CHAT_AFTER = SETTINGS["monitor.urgent_chat_after_seconds"].default;
const SILENT = SETTINGS["monitor.urgent_silent_fault_after_seconds"].default;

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

describe("urgent messages in the dev runner", () => {
  it("reach the inbox and the linked chat, and the ticket is escalated", async () => {
    const clock = new SimClock("2026-11-26T03:00:00.000Z");
    const now = () => clock.now();
    const events: EventEnvelope[] = [];
    telegram = new WebhookTelegramFake({ token: "123456:fake", clock });
    await telegram.start();
    runner = await startAll(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent", UI_LANGUAGE: "en" }),
      {
        ephemeralPorts: true,
        notify: { telegramBaseUrl: telegram.url, now },
        schedule: { now },
        monitor: { now },
        onEvent: (e) => void events.push(e),
      },
    );
    const { notify, monitor } = runner.urls;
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
    await call(`${monitor}/sessions/start`, { taskId: null, profile: "camera", deviceId: "d" });

    await clock.advanceBy(GAP * 1000);
    await runner.runGapCheck(now());
    await runner.runUrgentJob(now());
    await clock.advanceBy(CHAT_AFTER * 1000);
    await runner.runUrgentJob(now());

    expect(
      events.flatMap((e) =>
        e.type === "urgent.sent" ? [(e.payload as { channel: string }).channel] : [],
      ),
    ).toEqual(["web", "chat"]);
    expect(telegram.lastBotMessage(CHAT)!.text).toContain("focus window");
    const inbox = await fetch(`${notify}/inbox`, { headers: { "x-user-id": "u1" } });
    const items = ((await inbox.json()) as { data: { items: { messageKey: string }[] } }).data
      .items;
    expect(items.filter((i) => i.messageKey === "monitor.urgent.heartbeat_lost")).toHaveLength(1);

    // `rules` heard of the delivery: the silence limit runs from it, not from the ticket alone.
    const recorded = () => events.filter((e) => e.type === "fault.recorded");
    await clock.advanceBy((SILENT - CHAT_AFTER - 1) * 1000);
    await runner.runTrialJob(now());
    expect(recorded()).toHaveLength(0);
    await clock.advanceBy(1000);
    await runner.runTrialJob(now());
    expect(recorded()).toHaveLength(1);
  });
});
