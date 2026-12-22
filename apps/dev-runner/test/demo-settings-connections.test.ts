/**
 * B-134 (MW-600): what the model and channel cards of Settings show for the main demo user.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ConsentListResponseSchema,
  DiscordChannelStatusResponseSchema,
  SaveKeyResponseSchema,
  TelegramChannelStatusResponseSchema,
} from "@my-wife/contracts";
import { createMemoryStore } from "@my-wife/identity";
import { InMemoryInbox } from "@my-wife/notify";
import { aiDemoOptions } from "../src/ai-options";
import {
  createDemoBankMail,
  DEMO_FORWARDING_ADDRESS,
  DEMO_MAIN_FORWARDING_ADDRESS,
  type DemoBankMail,
} from "../src/demo-bank-mail";
import { demoConfigEnv, startDemoFakes, type DemoFakes } from "../src/demo-fakes";
import { createDemoNotifyClock, seedDemoInbox } from "../src/demo-inbox";
import { seedDemoMainConnections } from "../src/demo-main-connections";
import { createDemoWorld, DEMO_USER_ID, resetDemoState } from "../src/demo-state";
import {
  DEMO_LLM_API_KEY,
  DEMO_MAIN_LLM_API_KEY,
  DEMO_TELEGRAM_BOT_TOKEN,
  DEMO_TELEGRAM_BOT_USERNAME,
} from "../src/demo-values";
import { startAll, type Runner } from "../src/runner";

const env = {
  DEMO_LOGIN: "1",
  WEB_URL: "http://localhost:3000",
  DEMO_STATE_FILE: join(mkdtempSync(join(tmpdir(), "demo-main-")), "state.json"),
};
/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
const NOW = new Date("2026-11-28T02:35:00.000Z");
/** 09:12 local on the same day. */
const TESTED_AT = "2026-11-28T02:12:00.000Z";
const CANVAS_MODELS = [
  "claude-fable-5-2",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
];
const config = loadConfig({
  SESSION_SECRET: "s".repeat(40),
  LOG_LEVEL: "silent",
  ...demoConfigEnv(env),
});
const store = createMemoryStore();
const inbox = new InMemoryInbox();
let fakes: DemoFakes;
let bank: DemoBankMail;
let runner: Runner;
let inboxBefore: unknown;
let inboxSeeded: unknown;

async function call(url: string, userId: string, body?: unknown, method?: string) {
  const res = await fetch(url, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      "x-user-id": userId,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
const inboxOfMain = async () => (await call(`${runner.urls.notify}/inbox`, DEMO_USER_ID)).json;
const telegramStatus = async (userId: string) => {
  const res = await call(`${runner.urls.notify}/channels/telegram`, userId);
  const body = TelegramChannelStatusResponseSchema.parse(res.json);
  if (!body.ok) throw new Error("no status");
  return body.data;
};
type KeyView = { provider: string; model: string; valid: boolean; lastTest: unknown };
const keysOfMain = async () => {
  const res = await call(`${runner.urls.ai}/keys`, DEMO_USER_ID);
  return (res.json as { data: { keys: KeyView[] } }).data.keys;
};
const startBot = async () => {
  const res = await fetch(`${fakes.url}/telegram/start`);
  return { status: res.status, json: (await res.json()) as { replies: string[] } };
};

beforeAll(async () => {
  const aiClock = createDemoNotifyClock(() => NOW);
  await resetDemoState({ store, world: createDemoWorld(), now: NOW });
  bank = (await createDemoBankMail({ env, ingestUrl: () => runner.urls.ingest, now: () => NOW }))!;
  fakes = (await startDemoFakes({
    env,
    port: 0,
    now: () => NOW,
    notifyUrl: () => runner.urls.notify,
  }))!;
  runner = await startAll(config, {
    ephemeralPorts: true,
    env,
    identity: { store },
    ai: { ...aiDemoOptions(env), now: aiClock.now },
    notify: { ...fakes.notify, inbox, now: () => NOW },
    ingest: bank.ingest,
  });
  await seedDemoInbox({ inbox, userId: DEMO_USER_ID, now: NOW, locale: "vi", lateTask: "x" });
  inboxBefore = await inboxOfMain();
  await seedDemoMainConnections({ runner, fakes, aiClock, now: NOW });
  inboxSeeded = await inboxOfMain();
});
afterAll(async () => {
  await runner?.stop();
  await fakes?.stop();
});

describe("made-up key of the main demo user", () => {
  it("ends in the four characters of the artboard and differs from the setup key", () => {
    expect(DEMO_MAIN_LLM_API_KEY.endsWith("4f2a")).toBe(true);
    expect(DEMO_MAIN_LLM_API_KEY).not.toBe(DEMO_LLM_API_KEY);
  });

  it("is a valid anthropic key on the canvas model, tested at 09:12", async () => {
    expect(await keysOfMain()).toMatchObject([
      {
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        valid: true,
        lastTest: { at: TESTED_AT, result: "ok" },
      },
    ]);
  });

  it("lists the canvas models in order, fetched at 09:12", async () => {
    const res = await call(`${runner.urls.ai}/models`, DEMO_USER_ID);
    expect(res.json).toMatchObject({ data: { models: CANVAS_MODELS, fetchedAt: TESTED_AT } });
  });

  it("passes a test call", async () => {
    const res = await call(`${runner.urls.ai}/keys/test`, DEMO_USER_ID, undefined, "POST");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ data: { key: { lastTest: { result: "ok" } } } });
  });
});

describe("a wrong key in the demo", () => {
  it.each(["sk-ant-made-up-wrong", "sk-made-up-other-provider"])(
    "%s shows refused, not unreachable, and keeps the stored key",
    async (apiKey) => {
      const res = await call(`${runner.urls.ai}/keys`, DEMO_USER_ID, { apiKey });
      const body = SaveKeyResponseSchema.parse(res.json);
      if (!body.ok) throw new Error("unexpected");
      expect(body.data.key).toMatchObject({ valid: false, lastTest: { result: "refused" } });
      expect(await keysOfMain()).toMatchObject([{ valid: true, model: "claude-sonnet-5-5" }]);
    },
  );
});

describe("linked stand-in bot of the main demo user", () => {
  it("has Telegram linked and Discord not set up", async () => {
    expect(await telegramStatus(DEMO_USER_ID)).toEqual({
      connected: true,
      linked: true,
      botUsername: DEMO_TELEGRAM_BOT_USERNAME,
    });
    const res = await call(`${runner.urls.notify}/channels/discord`, DEMO_USER_ID);
    const body = DiscordChannelStatusResponseSchema.parse(res.json);
    expect(body).toMatchObject({ data: { connected: false, linked: false } });
  });

  it("answers a test message", async () => {
    const res = await call(
      `${runner.urls.notify}/channels/telegram/test`,
      DEMO_USER_ID,
      undefined,
      "POST",
    );
    expect(res.status).toBe(200);
  });

  it("leaves the Messages delivery lines as they were", async () => {
    expect(inboxSeeded).toEqual(inboxBefore);
  });

  it("leaves the stand-in as fresh as before for setup and hand use", async () => {
    expect((await startBot()).status).toBe(409);
    const connect = await call(`${runner.urls.notify}/channels/telegram`, "u-next", {
      botToken: DEMO_TELEGRAM_BOT_TOKEN,
      botUsername: DEMO_TELEGRAM_BOT_USERNAME,
    });
    expect(connect.status).toBe(201);
    const start = await startBot();
    const code = /\b\d{6}\b/.exec(start.json.replies.at(-1) ?? "")?.[0];
    const confirm = await call(`${runner.urls.notify}/channels/telegram/confirm`, "u-next", {
      code,
    });
    expect(confirm.status).toBe(200);
    expect((await telegramStatus(DEMO_USER_ID)).linked).toBe(true);
  });
});

describe("receiving address of the main demo user", () => {
  it("is a fixed made-up one, apart from the setup account's", async () => {
    expect(DEMO_MAIN_FORWARDING_ADDRESS).not.toBe(DEMO_FORWARDING_ADDRESS);
    const res = await call(`${runner.urls.ingest}/forwarding/address`, DEMO_USER_ID);
    expect(res.json).toMatchObject({ data: { address: DEMO_MAIN_FORWARDING_ADDRESS } });
  });
});

describe("consents of the main demo user (MW-612)", () => {
  const GRANTED = ["bank", "camera", "email", "evidence", "google_sync", "wake_photo"];

  it("has every consent granted except Apple Calendar sync", async () => {
    const res = await call(`${runner.urls.identity}/consents`, DEMO_USER_ID);
    const body = ConsentListResponseSchema.parse(res.json);
    if (!body.ok) throw new Error("no consents");
    const granted = body.data.consents.filter((c) => c.revokedAt === null).map((c) => c.kind);
    expect(granted.sort()).toEqual(GRANTED);
  });

  it("answers the consent check of other services accordingly", async () => {
    const check = async (kind: string) =>
      (await call(`${runner.urls.identity}/consents/${kind}/check`, DEMO_USER_ID)).json;
    for (const kind of GRANTED) {
      expect(await check(kind)).toMatchObject({ data: { granted: true } });
    }
    expect(await check("apple_calendar_sync")).toMatchObject({
      data: { granted: false, reason: "never_granted" },
    });
  });
});
