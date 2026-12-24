/** A second wake photo sent before schedule applied the grade of the first one (#1689). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PhotoHandoff } from "../src/channels/channel-service";
import { createWakePhotoHandler, createWakeRestClients } from "../src/wake/wake-photo";

const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";

/** schedule as notify sees it: the grade reaches it some time after ai answered (the bus). */
let state: "sent" | "received" | "graded";
/** Null: the grade is never applied. */
let applyAfterMs: number | null;
let grades: Array<"unclear" | "pass">;
/** Set: `/wake/today` fails that many times. */
let lookupFailures: number;
let gradings: number;
let lookups: number;
/** What schedule told the user. */
let replies: string[];

const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status });

async function fakeFetch(url: string): Promise<Response> {
  const { hostname, pathname } = new URL(url);
  if (hostname === "ai.test") {
    gradings++;
    const grade = grades.shift()!;
    if (applyAfterMs !== null) {
      setTimeout(() => (state = grade === "unclear" ? "sent" : "graded"), applyAfterMs);
    }
    return reply(200, { ok: true, data: { next: grade === "unclear" ? "retake" : "done" } });
  }
  if (pathname === "/wake/today") {
    lookups++;
    if (lookupFailures-- > 0) return reply(500, { ok: false });
    return reply(200, { ok: true, data: { wake: { challengeId: CID, state } } });
  }
  if (state === "graded") return reply(409, { ok: false, error: "schedule.challenge_graded" });
  const accepted = state === "sent";
  if (accepted) state = "received";
  else replies.push("pending");
  return reply(200, { ok: true, data: { accepted, challengeKey: "k" } });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fakeFetch);
  state = "sent";
  applyAfterMs = 700;
  grades = ["unclear", "pass"];
  lookupFailures = 0;
  gradings = 0;
  lookups = 0;
  replies = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const photo = (): PhotoHandoff => ({
  channel: "telegram",
  externalId: "chat-1",
  userId: "u1",
  bytes: new Uint8Array([1, 2, 3]),
  challengeId: CID,
  sentAt: "2026-11-23T23:02:00.000Z",
});

const handlerOf = () =>
  createWakePhotoHandler(
    createWakeRestClients({ schedule: "http://s.test", ai: "http://ai.test" }),
  );

/** Two photos at once, the first graded after its webhook. */
async function sendTwo() {
  const handler = handlerOf();
  const first: Promise<unknown>[] = [];
  const second = photo();
  const both = Promise.all([
    handler(photo(), (grading) => (first.push(grading), true)),
    handler(second),
  ]);
  await vi.advanceTimersByTimeAsync(60_000);
  await both;
  await Promise.all(first);
  return { second, handler };
}

describe("a second wake photo waiting its turn", () => {
  it("is graded once schedule has applied an unclear first grade", async () => {
    const { second } = await sendTwo();

    expect(gradings).toBe(2);
    expect(replies).toEqual([]);
    expect([...second.bytes]).toEqual([0, 0, 0]);
  });

  it("is not graded when the first photo passed", async () => {
    grades = ["pass"];

    await sendTwo();

    expect(gradings).toBe(1);
    expect(replies).toEqual([]);
    expect(state).toBe("graded");
  });

  it("goes to schedule for an answer when the grade is not applied in time", async () => {
    applyAfterMs = null;

    const { second } = await sendTwo();

    expect(gradings).toBe(1);
    // schedule tells the user the first photo is still being checked.
    expect(replies).toEqual(["pending"]);
    expect([...second.bytes]).toEqual([0, 0, 0]);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
  });

  it("waits only once for a grade that is never applied, however many photos queue", async () => {
    applyAfterMs = null;
    const handler = handlerOf();
    await handler(photo());

    const queued = Promise.all([handler(photo()), handler(photo()), handler(photo())]);
    await vi.advanceTimersByTimeAsync(60_000);
    await queued;

    // One full wait: the first look and one after each of its six pauses.
    expect(lookups).toBe(7);
    expect(replies).toEqual(["pending", "pending", "pending"]);
    expect(gradings).toBe(1);
  });

  it("waits again for the grade of a later photo", async () => {
    applyAfterMs = null;
    grades = ["unclear", "unclear"];
    const handler = handlerOf();
    await handler(photo());
    const late = handler(photo());
    await vi.advanceTimersByTimeAsync(60_000);
    await late;
    // The first grade arrives after all, and the next photo is graded.
    state = "sent";
    applyAfterMs = 700;
    grades = ["unclear", "pass"];
    await handler(photo());

    const next = handler(photo());
    await vi.advanceTimersByTimeAsync(60_000);
    await next;

    expect(gradings).toBe(3);
  });

  it("keeps waiting while schedule cannot be asked", async () => {
    lookupFailures = 2;

    await sendTwo();

    expect(gradings).toBe(2);
    expect(replies).toEqual([]);
  });

  it("also waits when it arrives after the first grading ended", async () => {
    const handler = handlerOf();
    await handler(photo());

    const second = handler(photo());
    await vi.advanceTimersByTimeAsync(60_000);
    await second;

    expect(gradings).toBe(2);
    expect(replies).toEqual([]);
  });

  it("does not look at schedule for a photo with no grade before it", async () => {
    await handlerOf()(photo());

    expect(lookups).toBe(0);
  });
});
