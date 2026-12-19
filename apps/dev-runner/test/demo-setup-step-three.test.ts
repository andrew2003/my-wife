import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SaveKeyResponseSchema, SetupProgressResponseSchema } from "@my-wife/contracts";
import { createMemoryStore } from "@my-wife/identity";
import { aiDemoOptions } from "../src/ai-options";
import { demoConfigEnv, startDemoFakes, type DemoFakes } from "../src/demo-fakes";
import { prepareDemoLogin, type DemoLogin } from "../src/demo-login";
import {
  DEMO_CONNECTIONS_EMAIL,
  DEMO_CONNECTIONS_USER_ID,
  DEMO_ONBOARDING_USER_ID,
  publishConnectionsSetup,
} from "../src/demo-onboarding";
import { runDemoReset } from "../src/demo-reset";
import {
  DEMO_DISCORD_APPLICATION_ID,
  DEMO_DISCORD_BOT_TOKEN,
  DEMO_DISCORD_PUBLIC_KEY,
  DEMO_LLM_API_KEY,
  DEMO_TELEGRAM_BOT_TOKEN,
  DEMO_TELEGRAM_BOT_USERNAME,
} from "../src/demo-values";
import { startAll, type Runner } from "../src/runner";

const env = {
  DEMO_LOGIN: "1",
  WEB_URL: "http://localhost:3000",
  DEMO_STATE_FILE: join(mkdtempSync(join(tmpdir(), "demo-setup-")), "state.json"),
};
const SECRET = "s".repeat(40);
const now = new Date();
const config = loadConfig({ SESSION_SECRET: SECRET, LOG_LEVEL: "silent", ...demoConfigEnv(env) });
const store = createMemoryStore();
const realFetch = globalThis.fetch;
/** Every host asked for while the tests ran. */
const hosts = new Set<string>();
let login: DemoLogin;
let fakes: DemoFakes;
let runner: Runner;

beforeAll(async () => {
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    hosts.add(new URL(input instanceof Request ? input.url : input).hostname);
    return realFetch(input, init);
  });
  login = (await prepareDemoLogin({ env, store, secret: SECRET, now, port: 0 }))!;
  fakes = (await startDemoFakes({
    env,
    port: 0,
    now: () => new Date(),
    notifyUrl: () => runner.urls.notify,
  }))!;
  runner = await startAll(config, {
    ephemeralPorts: true,
    env,
    identity: { store },
    ai: aiDemoOptions(env),
    notify: fakes.notify,
  });
  await publishConnectionsSetup(runner, now);
});
afterAll(async () => {
  await login?.stop();
  await runner?.stop();
  await fakes?.stop();
  vi.unstubAllGlobals();
});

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
async function progress(userId: string) {
  const res = await call(`${runner.urls.identity}/onboarding/progress`, userId);
  const body = SetupProgressResponseSchema.parse(res.json);
  if (!body.ok) throw new Error("no progress");
  return body.data;
}
const statusOf = async (userId: string, step: string) =>
  (await progress(userId)).items.find((i) => i.step === step)?.status;
const sixDigits = (text: string) => /\b\d{6}\b/.exec(text)![0];
const demoControl = async (path: string) => {
  const res = await fetch(`${fakes.url}${path}`);
  return { status: res.status, json: (await res.json()) as { replies: string[] } };
};

describe("demo account at setup step 3", () => {
  it("is seeded by demo:reset", async () => {
    const out = await runDemoReset({ DEMO_STATE_FILE: env.DEMO_STATE_FILE });
    expect(out).toContain(DEMO_CONNECTIONS_EMAIL);
  });

  it("signs in at /demo-login/connections with steps 1 and 2 done", async () => {
    const res = await fetch(`${login.url}/demo-login/connections`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://localhost:3000/onboarding");
    expect(res.headers.get("set-cookie")).toMatch(/^mw_session=/);

    const { state, resumeStep, items } = await progress(DEMO_CONNECTIONS_USER_ID);
    expect(state).toBe("onboarding");
    // The first item of step 3 is the one to resume at.
    expect(resumeStep).toBe("connect_channel");
    const done = items.filter((i) => i.status === "done").map((i) => i.step);
    expect(done).toEqual(["tour", "qa_templates"]);
  });

  it("has the budget draft that ending step 2 makes", async () => {
    const res = await call(`${runner.urls.budget}/budget/sample-cycle`, DEMO_CONNECTIONS_USER_ID);
    expect(res.status).toBe(200);
  });

  it("leaves the first onboarding account at step 1", async () => {
    const found = await progress(DEMO_ONBOARDING_USER_ID);
    expect(found.resumeStep).toBe("tour");
    expect(found.items.every((i) => i.status === "pending")).toBe(true);
  });
});

describe("made-up API key", () => {
  it("is answered as an anthropic key with 4 models, without an external request", async () => {
    const res = await call(`${runner.urls.ai}/keys`, DEMO_CONNECTIONS_USER_ID, {
      apiKey: DEMO_LLM_API_KEY,
    });
    const body = SaveKeyResponseSchema.parse(res.json);
    if (!body.ok) throw new Error("refused");
    expect(body.data.key).toMatchObject({ provider: "anthropic", valid: true });
    expect(body.data.models).toHaveLength(4);
    expect(await statusOf(DEMO_CONNECTIONS_USER_ID, "llm_key")).toBe("done");
    expect([...hosts]).toEqual(["127.0.0.1"]);
  });

  it("refuses every other key without sending it anywhere", async () => {
    const res = await call(`${runner.urls.ai}/keys`, "u-other", {
      apiKey: "sk-ant-some-other-made-up-key",
    });
    const body = SaveKeyResponseSchema.parse(res.json);
    if (!body.ok) throw new Error("unexpected");
    expect(body.data.key.valid).toBe(false);
    expect([...hosts]).toEqual(["127.0.0.1"]);
  });
});

describe("made-up bots", () => {
  it("links the Telegram bot without Telegram", async () => {
    expect((await demoControl("/telegram/start")).status).toBe(409);
    const connect = await call(`${runner.urls.notify}/channels/telegram`, "u-telegram", {
      botToken: DEMO_TELEGRAM_BOT_TOKEN,
      botUsername: DEMO_TELEGRAM_BOT_USERNAME,
    });
    expect(connect.status).toBe(201);
    const start = await demoControl("/telegram/start");
    expect(start.status).toBe(200);
    const code = sixDigits(start.json.replies.at(-1)!);
    const confirm = await call(`${runner.urls.notify}/channels/telegram/confirm`, "u-telegram", {
      code,
    });
    expect(confirm.status).toBe(200);
    expect(await statusOf("u-telegram", "connect_channel")).toBe("done");
    expect([...hosts]).toEqual(["127.0.0.1"]);
  });

  it("links the Discord bot without Discord", async () => {
    const connect = await call(`${runner.urls.notify}/channels/discord`, "u-discord", {
      botToken: DEMO_DISCORD_BOT_TOKEN,
      applicationId: DEMO_DISCORD_APPLICATION_ID,
      publicKey: DEMO_DISCORD_PUBLIC_KEY,
    });
    expect(connect.status).toBe(201);
    const { interactionsUrl } = (connect.json as { data: { interactionsUrl: string } }).data;
    const link = await demoControl(`/discord/link?endpoint=${encodeURIComponent(interactionsUrl)}`);
    expect(link.status).toBe(200);
    const code = sixDigits(link.json.replies.at(-1)!);
    const confirm = await call(`${runner.urls.notify}/channels/discord/confirm`, "u-discord", {
      code,
    });
    expect(confirm.status).toBe(200);
    expect(await statusOf("u-discord", "connect_channel")).toBe("done");
    expect([...hosts]).toEqual(["127.0.0.1"]);
  });

  it("only delivers to a Discord endpoint of this runner", async () => {
    for (const endpoint of ["https://example.test/elsewhere", "not a url", ""]) {
      const res = await demoControl(`/discord/link?endpoint=${encodeURIComponent(endpoint)}`);
      expect(res.status).toBe(400);
    }
    expect([...hosts]).toEqual(["127.0.0.1"]);
  });

  it("refuses a token that is not the made-up one", async () => {
    const res = await call(`${runner.urls.notify}/channels/telegram`, "u-bad", {
      botToken: "1:not-the-demo-token",
      botUsername: DEMO_TELEGRAM_BOT_USERNAME,
    });
    expect(res.status).toBe(400);
  });
});

describe("demo push", () => {
  it("saves a browser subscription with a key pair made at startup", async () => {
    const key = await call(`${runner.urls.notify}/push/public-key`, DEMO_CONNECTIONS_USER_ID);
    expect(key.status).toBe(200);
    const saved = await call(`${runner.urls.notify}/push/subscriptions`, DEMO_CONNECTIONS_USER_ID, {
      endpoint: "https://push.example.test/send/1",
      keys: { p256dh: "made-up-p256dh", auth: "made-up-auth" },
    });
    expect(saved.status).toBeLessThan(300);
  });
});

describe("demo fakes outside the demo", () => {
  it("do not start without DEMO_LOGIN and refuse production", async () => {
    const notifyUrl = () => "http://127.0.0.1:1";
    expect(await startDemoFakes({ env: {}, port: 0, now: () => now, notifyUrl })).toBeUndefined();
    expect(demoConfigEnv({})).toEqual({});
    const production = { DEMO_LOGIN: "1", NODE_ENV: "production" };
    await expect(
      startDemoFakes({ env: production, port: 0, now: () => now, notifyUrl }),
    ).rejects.toThrow();
    expect(demoConfigEnv(production)).toEqual({});
  });
});
