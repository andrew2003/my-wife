/**
 * The wake photo path as the deployed containers run it: schedule, ai and notify as separate
 * listening apps that only talk over internal REST and the bus, wired by the same factories their
 * `main.ts` files use. identity, Telegram and NATS are fakes.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeployedApp as createAiApp } from "@my-wife/ai";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import {
  createApp as createNotifyApp,
  createDeployedWakeCheckin,
  createDeployedWakeLookup,
  createDeployedWakePhotos,
  createTelegramBotService,
  InMemoryBotStore,
  InMemoryChannelLinkStore,
} from "@my-wife/notify";
import {
  createApp as createScheduleApp,
  createWakePorts,
  runPhotoGradedConsumer,
} from "@my-wife/schedule";
import { subject } from "@my-wife/service-kit";
import { sendJson, TelegramFake, type RouteContext } from "@my-wife/test-kit";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
});
const CHAT = "5151";
const H = { "x-user-id": "u1" };
// Wake time 06:00 local (UTC+7) is 23:00Z the day before.
const DUE = "2026-11-23T23:01:00.000Z";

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

/** Core NATS in memory: every subscriber of a subject gets each message. */
function createBus() {
  const subscribers = new Map<string, Set<(data: string | null) => void>>();
  return {
    isClosed: () => false,
    publish(name: string, data: string) {
      for (const push of subscribers.get(name) ?? []) push(data);
    },
    subscribe(name: string) {
      const queue: (string | null)[] = [];
      let wake: () => void = () => {};
      const push = (data: string | null) => {
        queue.push(data);
        wake();
      };
      const set = subscribers.get(name) ?? new Set();
      subscribers.set(name, set.add(push));
      const messages = (async function* () {
        for (;;) {
          if (queue.length === 0) await new Promise<void>((r) => (wake = r));
          const data = queue.shift();
          if (data === null || data === undefined) return;
          yield { string: () => data };
        }
      })();
      return Object.assign(messages, {
        unsubscribe: () => {
          set.delete(push);
          push(null);
        },
      });
    },
  };
}

const closers: Array<() => Promise<unknown>> = [];
let current: Date;
let consent: boolean;
let visionDown: boolean;
/** The photo is asked at `commit`; the button cases change the method. */
let routineSettings: Record<string, unknown>;
let telegram: WebhookTelegramFake;

async function listen(app: {
  listen(o: { port: number; host: string }): Promise<string>;
  close(): unknown;
}): Promise<string> {
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  closers.push(async () => app.close());
  return url;
}

async function fakeIdentity(): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, data: { granted: consent } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function deploy() {
  const bus = createBus();
  const events: EventEnvelope[] = [];
  const urls = { schedule: "", ai: "", notify: "" };
  const now = () => current;
  const readSettings = async () => routineSettings;

  const ai = await createAiApp(config, {
    nats: bus,
    identityUrl: await fakeIdentity(),
    readSettings,
    now,
    publish: async () => undefined,
    // No key is saved here; the injected model stands for one that can look at a photo.
    hasVisionModel: async () => true,
    visionModel: {
      grade: async ({ image }) => {
        if (visionDown) throw new Error("model unavailable");
        return image.toString("utf8").startsWith("unclear") ? "unclear" : "pass";
      },
    },
  });
  urls.ai = await listen(ai);

  const schedule = await createScheduleApp(config, {
    now,
    readSettings,
    publish: (event) => void events.push(event),
    ...createWakePorts({ aiUrl: () => urls.ai, notifyUrl: () => urls.notify }),
  });
  urls.schedule = await listen(schedule);
  const consumer = runPhotoGradedConsumer({
    nats: bus,
    prefix: config.natsSubjectPrefix,
    handler: schedule.onPhotoGraded,
    log: schedule.log,
  });
  closers.push(async () => {
    bus.publish(subject(config.natsSubjectPrefix, "ai.photo_graded"), null as never);
    await consumer;
  });

  // What outlives a notify restart: the bot and link records, not the open photo requests.
  const records = { store: new InMemoryBotStore(), links: new InMemoryChannelLinkStore() };
  const startNotify = async () => {
    const bots = createTelegramBotService({
      ...records,
      secretKey: Buffer.alloc(32, 9),
      telegramBaseUrl: telegram.url,
      publicBaseUrl: "https://notify.example.test",
      clock: { now },
      locale: "en",
      publish: async () => undefined,
    });
    const notify = createNotifyApp(config, {
      telegramBots: bots,
      now,
      wakeCheckin: createDeployedWakeCheckin({ scheduleUrl: () => urls.schedule }),
      openWakeChallenge: createDeployedWakeLookup({ scheduleUrl: () => urls.schedule }),
      wakePhotos: createDeployedWakePhotos({
        scheduleUrl: () => urls.schedule,
        aiUrl: () => urls.ai,
      }),
    });
    urls.notify = await listen(notify);
    return notify;
  };
  let notify = await startNotify();

  const webhook = async () => {
    const updates = (await (
      await fetch(`${telegram.url}/bot${telegram.token}/getUpdates`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
    ).json()) as { result: object[] };
    return notify.inject({
      method: "POST",
      url: new URL(telegram.webhookUrl).pathname,
      headers: { "x-telegram-bot-api-secret-token": telegram.secretToken },
      payload: updates.result.at(-1) as object,
    });
  };
  const link = async () => {
    await notify.inject({
      method: "POST",
      url: "/channels/telegram",
      headers: H,
      payload: { botToken: telegram.token, botUsername: "fake_bot" },
    });
    telegram.injectText(CHAT, "/start");
    await webhook();
    const code = /\b\d{6}\b/.exec(telegram.lastBotMessage(CHAT)?.text ?? "")![0];
    await notify.inject({
      method: "POST",
      url: "/channels/telegram/confirm",
      headers: H,
      payload: { code },
    });
  };

  await schedule.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });

  return {
    link,
    restartNotify: async () => {
      notify = await startNotify();
    },
    events,
    tapButton: async () => {
      const message = telegram
        .botMessages(CHAT)
        .filter((m) => m.buttons.length > 0)
        .at(-1)!;
      telegram.tapButton(CHAT, message.id, message.buttons[0]!.value);
      return webhook();
    },
    runWakeJob: () => schedule.runWakeJob(current),
    sendPhoto: async (content: string) => {
      telegram.injectPhoto(CHAT, Buffer.from(content));
      return webhook();
    },
    today: async () =>
      (await schedule.inject({ method: "GET", url: "/wake/today", headers: H })).json().data.wake,
    sent: () => events.filter((e) => e.type === "routine.wake_challenge_sent"),
  };
}

const lastText = () => telegram.lastBotMessage(CHAT)?.text ?? "";
const botMessages = () => telegram.botMessages(CHAT).map((m) => m.text);

beforeEach(async () => {
  current = new Date(DUE);
  consent = true;
  visionDown = false;
  routineSettings = { "routine.wake.level": "commit" };
  telegram = new WebhookTelegramFake({ token: "123456:fake", clock: { now: () => current } });
  await telegram.start();
  closers.push(() => telegram.stop());
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const CHALLENGE_TEXT = /^Good morning! .*send a photo/i;

describe("wake photo path across the deployed services", () => {
  it("takes the challenge from ai and has notify send it, then records it", async () => {
    const d = await deploy();
    await d.link();

    expect(await d.runWakeJob()).toEqual({ checked: 1, failed: [] });

    expect(lastText()).toMatch(CHALLENGE_TEXT);
    expect(d.sent()).toHaveLength(1);
    const wake = await d.today();
    expect(wake).toMatchObject({ state: "sent" });
    expect(wake.messageKey).toMatch(/^routine\.wake_challenge\./);
  });

  it("has ai grade the photo for that challenge and replies with the recorded wake", async () => {
    const d = await deploy();
    await d.link();
    await d.runWakeJob();
    current = new Date("2026-11-23T23:03:00.000Z");

    expect((await d.sendPhoto("a morning photo")).statusCode).toBe(200);

    await vi.waitFor(async () =>
      expect(await d.today()).toMatchObject({ state: "graded", grade: "pass", minutesLate: 3 }),
    );
    await vi.waitFor(() => expect(lastText()).toBe("Recorded wake at 06:03, 3 minutes late."));
    const graded = d.events.filter((e) => e.type === "routine.wake_graded");
    expect(graded).toHaveLength(1);
    expect(graded[0]!.payload).toMatchObject({ challengeId: (await d.today()).challengeId });
  });

  it("accepts a second photo for the same challenge after an unclear one", async () => {
    const d = await deploy();
    await d.link();
    await d.runWakeJob();

    await d.sendPhoto("unclear picture");
    await vi.waitFor(() =>
      expect(lastText()).toBe("I could not tell from that photo. Please send another one."),
    );
    await d.sendPhoto("a better picture");

    await vi.waitFor(async () => expect(await d.today()).toMatchObject({ grade: "pass" }));
  });

  it("asks for the photo again when ai fails, and grades the next one", async () => {
    const d = await deploy();
    await d.link();
    await d.runWakeJob();
    visionDown = true;
    current = new Date("2026-11-23T23:03:00.000Z");

    expect((await d.sendPhoto("a morning photo")).statusCode).toBe(200);

    // The webhook is acknowledged before the grading, so the reply follows it (#1687).
    await vi.waitFor(() =>
      expect(lastText()).toMatch(/^Something went wrong on my side.*send it again/),
    );
    expect(await d.today()).toMatchObject({ state: "sent", grade: null });

    visionDown = false;
    current = new Date("2026-11-23T23:05:00.000Z");
    await d.sendPhoto("the same morning again");
    await vi.waitFor(async () =>
      expect(await d.today()).toMatchObject({ state: "graded", grade: "pass", minutesLate: 0 }),
    );
  });

  it("takes a photo after notify restarted, for the open challenge schedule holds", async () => {
    const d = await deploy();
    await d.link();
    await d.runWakeJob();
    await d.restartNotify();
    current = new Date("2026-11-23T23:03:00.000Z");

    expect((await d.sendPhoto("a morning photo")).statusCode).toBe(200);

    await vi.waitFor(async () =>
      expect(await d.today()).toMatchObject({ state: "graded", grade: "pass", minutesLate: 3 }),
    );
  });

  it("records nothing when the challenge cannot be sent, and sends it on a later run", async () => {
    const d = await deploy();

    expect((await d.runWakeJob()).failed).toEqual(["u1"]);
    expect(d.sent()).toHaveLength(0);
    expect(await d.today()).toBeNull();

    await d.link();
    await d.runWakeJob();
    expect(lastText()).toMatch(CHALLENGE_TEXT);
    expect(d.sent()).toHaveLength(1);
  });

  it("sends the button instead of a challenge without the wake photo consent", async () => {
    const d = await deploy();
    await d.link();
    consent = false;
    const before = botMessages().length;

    expect(await d.runWakeJob()).toEqual({ checked: 1, failed: [] });

    expect(botMessages()).toHaveLength(before + 2);
    expect(telegram.botMessages(CHAT).at(-2)).toMatchObject({
      buttons: [{ label: "I am up", value: "wake.2026-11-24:up" }],
    });
    expect(lastText()).toMatch(/^Quick question:/);
    expect(d.sent()).toHaveLength(0);
    expect(await d.today()).toBeNull();
    expect((await d.tapButton()).statusCode).toBe(200);
    expect(d.events.filter((e) => e.type === "routine.checkin_recorded")).toHaveLength(1);
  });
});

describe("wake button across the deployed services", () => {
  it("sends the button, takes the tap back to schedule and replies", async () => {
    routineSettings = {
      "routine.wake.level": "commit",
      "routine.commit.wake": { method: "button" },
    };
    const d = await deploy();
    await d.link();
    current = new Date("2026-11-23T23:00:00.000Z");

    expect(await d.runWakeJob()).toEqual({ checked: 1, failed: [] });
    expect(telegram.lastBotMessage(CHAT)).toMatchObject({
      text: expect.stringMatching(/Tap the button/),
      buttons: [{ label: "I am up", value: "wake.2026-11-24:up" }],
    });
    current = new Date("2026-11-23T23:04:00.000Z");
    expect((await d.tapButton()).statusCode).toBe(200);

    expect(lastText()).toBe("Recorded wake at 06:04, 4 minutes late.");
    expect(d.events.filter((e) => e.type === "routine.checkin_recorded")).toHaveLength(1);
    expect(d.sent()).toHaveLength(0);
  });
});
