import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SetupProgressResponseSchema } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { WebhookTelegramFake } from "../../../services/notify/test/helpers/telegram-webhook-fake";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
});
const TOKEN = "123456:runner-bot-token";
const clock = new SimClock(new Date().toISOString());
const telegram = new WebhookTelegramFake({ clock, token: TOKEN });
const USER = "u1";
let runner: Runner;

beforeAll(async () => {
  await telegram.start();
  runner = await startAll(config, {
    ephemeralPorts: true,
    env: { WEB_URL: "https://app.example.test" },
    notify: { telegramBaseUrl: telegram.url, now: () => clock.now() },
    // The provider accepts only keys that say so.
    ai: {
      modelCatalog: {
        listModels: async (_provider, key) => {
          if (!key.includes("good")) throw new Error("refused");
          return ["gpt-4o-mini"];
        },
      },
    },
  });
});
afterAll(async () => {
  await runner?.stop();
  await telegram.stop();
});

async function call(url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "x-user-id": USER,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
async function item(step: string) {
  const res = await call(`${runner.urls.identity}/onboarding/progress`);
  const body = SetupProgressResponseSchema.parse(res.json);
  if (!body.ok) throw new Error("no progress");
  return body.data.items.find((i) => i.step === step);
}

describe("setup checks of the running app", () => {
  it("passes llm_key once a key is accepted through /keys", async () => {
    expect((await item("llm_key"))?.status).toBe("pending");
    await call(`${runner.urls.ai}/keys`, { apiKey: "sk-bad-000000000000" });
    expect((await item("llm_key"))?.status).toBe("pending");
    await call(`${runner.urls.ai}/keys`, { apiKey: "sk-good-000000000000" });
    expect(await item("llm_key")).toMatchObject({ status: "done", checked: true });
  });

  it("passes connect_channel once a Telegram bot is linked", async () => {
    expect((await item("connect_channel"))?.status).toBe("pending");
    const connect = await call(`${runner.urls.notify}/channels/telegram`, {
      botToken: TOKEN,
      botUsername: "fake_bot",
    });
    expect(connect.status).toBe(201);
    await call(
      `${runner.urls.notify}${new URL(telegram.webhookUrl!).pathname.replace("/api/notify", "")}`,
      { message: { text: "/start", chat: { id: 5151, type: "private" } } },
      { "x-telegram-bot-api-secret-token": telegram.webhookSecretToken! },
    );
    const code = /\b\d{6}\b/.exec(telegram.lastBotMessage("5151")!.text!)![0];
    await call(`${runner.urls.notify}/channels/telegram/confirm`, { code });
    expect(await item("connect_channel")).toMatchObject({ status: "done", checked: true });
  });
});
