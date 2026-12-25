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
const LATER = "2026-11-23T23:05:00.000Z";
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

  const refusal = { challengeId: CID, reason: "photo_too_large", sentAt: SENT };

  // Q-0045: it is never reported as lost, which would excuse the morning.
  it.each([
    ["refused by ai", {}, ["/wake/photos", "ai", "/wake/photos/refused"]],
    [
      "over the download cap, without asking ai",
      { bytes: new Uint8Array(), tooLarge: true },
      ["/wake/photos", "/wake/photos/refused"],
    ],
  ])("%s: not released as lost, and the user hears it is too large", async (_name, over, paths) => {
    const s = services(tooLarge);
    await expect(handler()(photo(over))).resolves.toEqual(TOO_LARGE);
    expect(s.paths()).toEqual(paths);
    expect(s.calls.at(-1)!.body).toEqual(refusal);
  });

  it("is followed by a smaller photo that is graded as usual", async () => {
    const s = services(tooLarge, done);
    const h = handler();
    await h(photo());
    await expect(h(photo({ sentAt: LATER }))).resolves.toBeUndefined();
    expect(s.paths()).toEqual(["/wake/photos", "ai", "/wake/photos/refused", "/wake/photos", "ai"]);
  });

  it.each([
    ["schedule takes the photo but not the report", false],
    ["schedule cannot be told of the photo at all", true],
  ])("over the cap, when %s: told again, never as lost", async (_name, down) => {
    vi.useFakeTimers();
    let up = false;
    const refusals: unknown[][] = [];
    const lost: unknown[][] = [];
    const schedule: ScheduleWakePort = {
      reportPhoto: async () => {
        if (down) throw new Error("schedule is down");
        return { accepted: true, challengeKey: "k" };
      },
      reportFailure: async (...args) => void lost.push(args),
      reportRefusal: async (...args) => {
        if (!up) throw new Error("schedule is down");
        refusals.push(args);
      },
    };
    const ai = { gradePhoto: async () => undefined };
    const h = createWakePhotoHandler({ schedule, ai });
    await expect(h(photo({ bytes: new Uint8Array(), tooLarge: true }))).resolves.toEqual(TOO_LARGE);
    up = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(refusals).toEqual([["u1", CID, "photo_too_large", SENT]]);
    expect(lost).toEqual([]);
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

describe("ai stays busy with a photo it would have to downscale", () => {
  const BUSY_TOO_LARGE = { key: "routine.wake_photo_too_large_busy", params: {} };
  /** Over 10 MiB as base64, the size from which ai holds a photo alone. */
  const big = () => photo({ bytes: new Uint8Array(8 * 1024 * 1024) });

  it("never releases it as lost, which would excuse the morning", async () => {
    vi.useFakeTimers();
    const s = services(busy);
    const outcome = handler()(big());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(outcome).resolves.toEqual(BUSY_TOO_LARGE);
    expect(s.paths()).toEqual(["/wake/photos", "ai", "ai", "ai", "/wake/photos/refused"]);
    expect(s.calls.at(-1)!.body).toEqual({
      challengeId: CID,
      reason: "photo_too_large",
      sentAt: SENT,
    });
  });

  it("is graded when a retry gets through", async () => {
    vi.useFakeTimers();
    const s = services(busy, done);
    const outcome = handler()(big());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(outcome).resolves.toBeUndefined();
    expect(s.paths()).toEqual(["/wake/photos", "ai", "ai"]);
  });

  it.each(["en", "vi"] as const)("asks for a smaller photo in %s", (locale) => {
    expect(renderMessage(BUSY_TOO_LARGE, locale)).not.toContain("routine.");
  });
});

// #1737: a user's own uploads that keep ai busy must not excuse the morning.
describe("ai stays busy because of the user's own uploads", () => {
  const BUSY_OWN = { key: "routine.wake_photo_busy_own", params: {} };
  const ownBusy = () => {
    const res = busy();
    res.headers.set("x-busy-cause", "own");
    return res;
  };
  const down = () => respond(503, { ok: false, error: "consent_unavailable" });
  const big = () => photo({ bytes: new Uint8Array(8 * 1024 * 1024) });
  const refused = { challengeId: CID, reason: "photo_too_large", sentAt: SENT };

  it.each([
    ["a small photo", photo, [ownBusy]],
    ["a large photo", big, [ownBusy]],
    ["only the first answer says so", photo, [ownBusy, busy]],
    ["only the last answer says so", photo, [busy, busy, ownBusy]],
  ])("excuses nothing: %s", async (_name, make, answers) => {
    vi.useFakeTimers();
    const s = services(...answers);
    const outcome = handler()(make());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(outcome).resolves.toEqual(BUSY_OWN);
    expect(s.paths()).toEqual(["/wake/photos", "ai", "ai", "ai", "/wake/photos/refused"]);
    expect(s.calls.at(-1)!.body).toEqual(refused);
  });

  it.each([
    ["ai is busy with other users", [busy]],
    ["ai is down", [down]],
    ["ai goes down after a busy answer", [ownBusy, down]],
  ])("still excuses a platform outage: %s", async (_name, answers) => {
    vi.useFakeTimers();
    const s = services(...answers);
    const outcome = expect(handler()(photo())).rejects.toBeInstanceOf(UserToldError);
    await vi.advanceTimersByTimeAsync(60_000);
    await outcome;
    expect(s.paths().at(-1)).toBe("/wake/photos/failed");
    expect(s.paths()).not.toContain("/wake/photos/refused");
  });

  it("is graded when a retry gets through", async () => {
    vi.useFakeTimers();
    const s = services(ownBusy, done);
    const outcome = handler()(photo());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(outcome).resolves.toBeUndefined();
    expect(s.paths()).toEqual(["/wake/photos", "ai", "ai"]);
  });

  it.each(["en", "vi"] as const)("says why in %s", (locale) => {
    expect(renderMessage(BUSY_OWN, locale)).not.toContain("routine.");
  });
});
