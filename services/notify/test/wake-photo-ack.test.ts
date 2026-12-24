/** The chat webhook is acknowledged before a wake photo is graded (#1687). */
import { afterEach, beforeEach, describe, expect, it, vi as vitest } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { InMemoryChannelLinkStore } from "../src/channels/channel-service";
import { createTelegramBotService, InMemoryBotStore } from "../src/channels/telegram-bots";
import { InMemoryInbox } from "../src/dispatch/dispatcher";
import { renderMessage } from "../src/i18n";
import {
  AiRefusedError,
  createWakePhotoHandler,
  createWakeRestClients,
  type AiWakePort,
} from "../src/wake/wake-photo";
import { WebhookTelegramFake } from "./helpers/telegram-webhook-fake";

const CHAT = "5151";
const START = "2026-11-23T23:00:00.000Z";

let clock: SimClock;
let telegram: WebhookTelegramFake;
let app: ReturnType<typeof createApp>;
/** What happened, in order. */
let log: string[];
let taps: string[];
let nextChallenge: () => string;
/** Schedule fails to answer about that many photos, and takes a release only when `releases`. */
let photoFailures: number;
let releases: boolean;
/** Each call of ai waits here until the test answers it. */
let grades: Array<{ done: () => void; fail: (error: Error) => void }>;

const heldAi: AiWakePort = {
  gradePhoto: (_userId, request) => {
    log.push(`grade ${request.challengeId}`);
    return new Promise<void>((done, fail) => grades.push({ done, fail }));
  },
};

function start(ai: AiWakePort = heldAi) {
  const handler = createWakePhotoHandler({
    schedule: {
      reportPhoto: async (_u, challengeId) => {
        if (photoFailures-- > 0) throw new Error("schedule is down");
        log.push(`schedule ${challengeId}`);
        return { accepted: true, challengeKey: "k" };
      },
      reportFailure: async () => {
        log.push("released");
        if (releases) return;
        // Schedule cannot be told, so notify itself has to ask for the resend.
        throw new Error("schedule is down");
      },
      reportRefusal: async () => undefined,
    },
    ai,
  });
  app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    telegramBots: createTelegramBotService({
      links: new InMemoryChannelLinkStore(),
      store: new InMemoryBotStore(),
      secretKey: Buffer.alloc(32, 5),
      publicBaseUrl: "https://notify.example.test",
      telegramBaseUrl: telegram.url,
      clock,
      publish: async () => {},
    }),
    inbox: new InMemoryInbox(),
    userLocale: async () => "vi",
    now: () => clock.now(),
    openWakeChallenge: async () => nextChallenge(),
    wakeCheckin: async (_u, _day, tappedAt) => void taps.push(tappedAt),
    wakePhotos: handler,
  });
}

beforeEach(async () => {
  clock = new SimClock(START);
  telegram = new WebhookTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
  await telegram.start();
  log = [];
  taps = [];
  grades = [];
  nextChallenge = () => "c1";
  photoFailures = 0;
  releases = false;
});
afterEach(async () => {
  for (const grade of grades) grade.done();
  await app.close();
  await telegram.stop();
  vitest.unstubAllGlobals();
});

const post = (url: string, payload: object) =>
  app.inject({ method: "POST", url, headers: { "x-user-id": "u1" }, payload });

async function latestUpdate() {
  const res = await fetch(`${telegram.url}/bot${telegram.token}/getUpdates`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  return ((await res.json()) as { result: object[] }).result.at(-1)!;
}

async function webhook(update?: object) {
  const payload = update ?? (await latestUpdate());
  return app.inject({
    method: "POST",
    url: new URL(telegram.webhookUrl!).pathname,
    headers: { "x-telegram-bot-api-secret-token": telegram.webhookSecretToken! },
    payload,
  });
}

async function link() {
  await post("/channels/telegram", { botToken: telegram.token, botUsername: "fake_bot" });
  telegram.injectText(CHAT, "/start");
  await webhook();
  const code = /\b\d{6}\b/.exec(telegram.lastBotMessage(CHAT)!.text)![0];
  await post("/channels/telegram/confirm", { code });
}

async function sendPhoto() {
  telegram.injectPhoto(CHAT, new Uint8Array([1, 2, 3]));
  return webhook();
}

const botTexts = () => telegram.botMessages(CHAT).map((m) => m.text);
const vi = (key: string) => renderMessage({ key, params: {} }, "vi");

describe("a wake photo that takes long to grade", () => {
  it("is acknowledged once schedule holds it, and graded afterwards", async () => {
    start();
    await link();

    expect((await sendPhoto()).statusCode).toBe(200);

    // Schedule knows of the photo before the ack: a stop from here on cannot make a fault.
    expect(log).toEqual(["schedule c1", "grade c1"]);
    const before = botTexts().length;
    grades[0]!.done();
    await app.chatIdle();
    expect(botTexts()).toHaveLength(before);
    expect(log).toEqual(["schedule c1", "grade c1"]);
  });

  it("releases the photo and asks for it again when grading fails", async () => {
    start();
    await link();
    await sendPhoto();
    const before = botTexts().length;

    grades[0]!.fail(new Error("ai is down"));
    await app.chatIdle();

    expect(log.at(-1)).toBe("released");
    expect(botTexts().slice(before)).toEqual([vi("routine.wake_photo_resend")]);
  });

  it("says why ai refused the photo", async () => {
    start();
    await link();
    await sendPhoto();
    const before = botTexts().length;

    grades[0]!.fail(new AiRefusedError("limit_reached"));
    await app.chatIdle();

    expect(botTexts().slice(before)).toEqual([vi("routine.wake_photo_limit")]);
  });

  it("is acknowledged while a busy ai is asked again, and times a tap on arrival", async () => {
    const realFetch = globalThis.fetch;
    let asked = 0;
    vitest.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (new URL(url).hostname !== "ai.test") return realFetch(url, init);
      asked++;
      return new Response(JSON.stringify({ ok: false, error: "busy" }), { status: 503 });
    });
    start(createWakeRestClients({ schedule: "http://s.test", ai: "http://ai.test" }).ai);
    await link();

    expect((await sendPhoto()).statusCode).toBe(200);
    // The first retry waits two seconds: the ack did not.
    expect(asked).toBeLessThan(2);

    await clock.advanceBy(3_000);
    const tap = {
      update_id: 9001,
      callback_query: { id: "q1", from: { id: Number(CHAT) }, data: "wake.2026-11-24:up" },
    };
    expect((await webhook(tap)).statusCode).toBe(200);
    expect(taps).toEqual(["2026-11-23T23:00:03.000Z"]);

    await app.chatIdle();
    expect(asked).toBe(3);
    expect(log.at(-1)).toBe("released");
    expect(botTexts().at(-1)).toBe(vi("routine.wake_photo_resend"));
  }, 20_000);

  it("is finished before the app closes", async () => {
    start();
    await link();
    await sendPhoto();
    let closed = false;
    const closing = app.close().then(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);
    grades[0]!.done();
    await closing;
  });

  it("holds the webhook once four photos are being graded", async () => {
    let n = 0;
    nextChallenge = () => `c${++n}`;
    start();
    await link();
    for (let i = 0; i < 4; i++) expect((await sendPhoto()).statusCode).toBe(200);

    let acked = false;
    const fifth = sendPhoto().then(() => (acked = true));
    await vitest.waitFor(() => expect(grades).toHaveLength(5));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(acked).toBe(false);
    grades[4]!.done();
    await fifth;
  });

  it("holds the next photo of the same challenge until this one is graded", async () => {
    start();
    await link();
    await sendPhoto();

    let acked = false;
    const second = sendPhoto().then(() => (acked = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // It waits its turn: neither acknowledged nor handed to schedule before the first grade.
    expect(acked).toBe(false);
    expect(log).toEqual(["schedule c1", "grade c1"]);
    grades[0]!.done();
    await vitest.waitFor(() => expect(grades).toHaveLength(2));
    await second;
  });
});

describe("a photo update the platform delivers again", () => {
  async function photoUpdate() {
    telegram.injectPhoto(CHAT, new Uint8Array([1, 2, 3]));
    return latestUpdate();
  }
  const graded = () => log.filter((entry) => entry.startsWith("grade")).length;

  it("is not graded twice after an unclear grade", async () => {
    start();
    await link();
    const update = await photoUpdate();
    await webhook(update);
    grades[0]!.done();
    await app.chatIdle();
    const before = botTexts().length;

    expect((await webhook(update)).statusCode).toBe(200);
    await app.chatIdle();

    expect(log).toEqual(["schedule c1", "grade c1"]);
    expect(botTexts()).toHaveLength(before);
  });

  it("is acknowledged at once while the first delivery is still being graded", async () => {
    start();
    await link();
    const update = await photoUpdate();
    await webhook(update);

    expect((await webhook(update)).statusCode).toBe(200);

    expect(log).toEqual(["schedule c1", "grade c1"]);
  });

  it("is graded again when the grading failed", async () => {
    releases = true;
    start();
    await link();
    const update = await photoUpdate();
    await webhook(update);
    grades[0]!.fail(new Error("ai is down"));
    await app.chatIdle();

    await webhook(update);

    expect(graded()).toBe(2);
  });

  it("is handled again when schedule did not take it", async () => {
    releases = true;
    photoFailures = 1;
    start();
    await link();
    const update = await photoUpdate();
    await webhook(update);
    expect(graded()).toBe(0);

    await webhook(update);

    expect(graded()).toBe(1);
  });

  it("is handled again when the download failed", async () => {
    releases = true;
    start();
    await link();
    const update = await photoUpdate();
    const broken = structuredClone(update) as {
      message: { photo: Array<{ file_id: string }> };
    };
    for (const size of broken.message.photo) size.file_id = "gone";
    await webhook(broken);
    expect(graded()).toBe(0);

    await webhook(update);

    expect(graded()).toBe(1);
  });

  it("is handled again when the open challenge could not be read", async () => {
    let asked = 0;
    nextChallenge = () => {
      if (asked++ === 0) throw new Error("schedule is down");
      return "c1";
    };
    start();
    await link();
    const update = await photoUpdate();
    await webhook(update);

    await webhook(update);

    expect(graded()).toBe(1);
  });
});
