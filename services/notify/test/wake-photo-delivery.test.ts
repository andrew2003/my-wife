/** The send time, a busy ai, an oversize photo and the download cap (#1471). */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PhotoHandoff } from "../src/channels/channel-service";
import { createDiscordChannel } from "../src/channels/discord";
import { MAX_PHOTO_BYTES, PhotoTooLargeError } from "../src/channels/photo-download";
import { createTelegramChannel } from "../src/channels/telegram";
import { renderMessage } from "../src/i18n";
import {
  createWakePhotoHandler,
  createWakeRestClients,
  type ScheduleWakePort,
  UserToldError,
} from "../src/wake/wake-photo";

const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
const SENT = "2026-11-23T23:02:00.000Z";
const URLS = { schedule: "http://schedule.test", ai: "http://ai.test" };
const TOO_LARGE = { key: "routine.wake_photo_too_large", params: {} };

const photo = (overrides: Partial<PhotoHandoff> = {}): PhotoHandoff => ({
  channel: "telegram",
  externalId: "chat-1",
  userId: "u1",
  bytes: new Uint8Array([1, 2, 3]),
  challengeId: CID,
  sentAt: SENT,
  ...overrides,
});

const respond = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** schedule accepts the photo; ai gives the answers in turn, the last one for good. */
function services(...aiAnswers: Array<() => Response>) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const { hostname, pathname } = new URL(url);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ path: hostname === "ai.test" ? "ai" : pathname, body });
    if (hostname === "ai.test") {
      return (aiAnswers.length > 1 ? aiAnswers.shift()! : aiAnswers[0]!)();
    }
    return respond(200, {
      ok: true,
      data: { accepted: true, challengeKey: "k", released: true },
    });
  });
  return { calls, paths: () => calls.map((c) => c.path) };
}

const busy = () => respond(503, { ok: false, error: "busy" });
const done = () => respond(200, { ok: true, data: { next: "done" } });
const tooLarge = () => respond(413, { ok: false, error: "photo_too_large" });
const handler = () => createWakePhotoHandler(createWakeRestClients(URLS));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the send time of a photo processed late", () => {
  it("reaches ai with the photo", async () => {
    const s = services(done);
    await handler()(photo());
    expect(s.calls.find((c) => c.path === "ai")!.body).toEqual({
      imageBase64: "AQID",
      sentAt: SENT,
    });
  });
});

describe("ai is busy", () => {
  it("is asked again, and the photo is not released", async () => {
    vi.useFakeTimers();
    const s = services(busy, busy, done);
    const outcome = handler()(photo());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(outcome).resolves.toBeUndefined();
    expect(s.paths()).toEqual(["/wake/photos", "ai", "ai", "ai"]);
    expect(s.calls.at(-1)!.body).toEqual({ imageBase64: "AQID", sentAt: SENT });
  });

  it("releases the photo only after the retries", async () => {
    vi.useFakeTimers();
    const s = services(busy);
    const outcome = expect(handler()(photo())).rejects.toBeInstanceOf(UserToldError);
    await vi.advanceTimersByTimeAsync(60_000);
    await outcome;
    expect(s.paths()).toEqual(["/wake/photos", "ai", "ai", "ai", "/wake/photos/failed"]);
  });

  it("does not repeat another failure of ai", async () => {
    const s = services(() => respond(503, { ok: false, error: "consent_unavailable" }));
    await expect(handler()(photo())).rejects.toBeInstanceOf(UserToldError);
    expect(s.paths()).toEqual(["/wake/photos", "ai", "/wake/photos/failed"]);
  });
});

describe("an oversize photo", () => {
  it("has its own message in both locales", () => {
    for (const locale of ["en", "vi"] as const) {
      const text = renderMessage(TOO_LARGE, locale);
      expect(text).not.toBe(TOO_LARGE.key);
      expect(text).not.toBe(
        renderMessage({ key: "routine.wake_photo_resend", params: {} }, locale),
      );
    }
  });

  it("refused by ai: released as before, and the user hears it is too large", async () => {
    const s = services(tooLarge);
    await expect(handler()(photo())).resolves.toEqual(TOO_LARGE);
    expect(s.paths()).toEqual(["/wake/photos", "ai", "/wake/photos/failed"]);
  });

  it("over the download cap: released the same way without asking ai", async () => {
    const s = services(done);
    await expect(handler()(photo({ bytes: new Uint8Array(), tooLarge: true }))).resolves.toEqual(
      TOO_LARGE,
    );
    expect(s.paths()).toEqual(["/wake/photos", "/wake/photos/failed"]);
  });

  it("does not ask for a resend when schedule cannot be told yet", async () => {
    vi.useFakeTimers();
    const schedule: ScheduleWakePort = {
      reportPhoto: async () => ({ accepted: true, challengeKey: "k" }),
      reportFailure: async () => {
        throw new Error("schedule is down");
      },
      reportRefusal: async () => undefined,
    };
    const ai = { gradePhoto: async () => undefined };
    await expect(
      createWakePhotoHandler({ schedule, ai })(photo({ bytes: new Uint8Array(), tooLarge: true })),
    ).resolves.toEqual(TOO_LARGE);
  });
});

describe("the photo download cap", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  /** A Bot API that serves a file of `size` bytes, with or without saying its length. */
  async function telegramServing(size: number, declared: boolean) {
    server = createServer((req, res) => {
      if (req.url!.endsWith("/getFile")) {
        res.end(JSON.stringify({ ok: true, result: { file_path: "p.jpg" } }));
        return;
      }
      if (declared) res.setHeader("content-length", size);
      res.on("error", () => {});
      res.write(Buffer.alloc(size >> 1, 7));
      res.end(Buffer.alloc(size - (size >> 1), 7));
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    return createTelegramChannel({
      baseUrl: `http://127.0.0.1:${port}`,
      token: "t",
      clock: { now: () => new Date() },
    });
  }
  const reply = {
    kind: "photo",
    challengeId: null,
    fileRef: "f",
    externalId: "1",
    sentAt: SENT,
  } as const;

  it("is the most ai takes", () => {
    expect(MAX_PHOTO_BYTES).toBe(10 * 1024 * 1024);
  });

  it.each([true, false])("takes a photo of the cap (length declared: %s)", async (declared) => {
    const channel = await telegramServing(MAX_PHOTO_BYTES, declared);
    const bytes = await channel.receivePhoto(reply);
    expect(bytes.length).toBe(MAX_PHOTO_BYTES);
    expect([bytes[0], bytes.at(-1)]).toEqual([7, 7]);
  });

  it.each([true, false])("stops above the cap (length declared: %s)", async (declared) => {
    const channel = await telegramServing(MAX_PHOTO_BYTES + 1, declared);
    await expect(channel.receivePhoto(reply)).rejects.toBeInstanceOf(PhotoTooLargeError);
  });

  it("applies to Discord attachments too", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response(new Uint8Array(MAX_PHOTO_BYTES + 1), { status: 200 }),
    );
    const channel = createDiscordChannel({
      baseUrl: "http://discord.test",
      token: "t",
      clock: { now: () => new Date() },
    });
    await expect(
      channel.receivePhoto({ ...reply, fileRef: "https://cdn.discordapp.com/a.jpg" }),
    ).rejects.toBeInstanceOf(PhotoTooLargeError);
  });
});
