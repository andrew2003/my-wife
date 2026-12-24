/** The reply of a released wake photo is sent outside the wake and routine queues (#1682). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { createMemoryWakeStore } from "../src/wake";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
// Wake 06:00 local (UTC+7) on 2026-11-24 is 23:00Z the day before.
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const at = (minutes: number) => new Date(WAKE_MS + minutes * 60_000);

async function setup() {
  let now = at(0);
  let gate: Promise<void> | undefined;
  let broken = false;
  const replies: { key: string; state?: string }[] = [];
  const wakeStore = createMemoryWakeStore();
  const app = await createApp(config, {
    now: () => now,
    wakeStore,
    publish: async () => undefined,
    readSettings: async () => ({ "routine.wake.level": "commit" }),
    generateWakeChallenge: async () => ({
      challengeId: CID,
      key: "routine.wake_challenge.sink",
      params: {},
    }),
    sendPhotoRequest: async () => undefined,
    sendReply: async (_u, m) => {
      replies.push({ key: m.key, state: wakeStore.get(CID)?.state });
      // Only one send is held: an I-am-up tap sends a reply of its own.
      const held = gate;
      gate = undefined;
      await held;
      if (broken) throw new Error("notify down");
    },
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const post = async (minutes: number, url: string, payload: object) => {
    now = at(minutes);
    return app.inject({ method: "POST", url, headers: H, payload });
  };
  await app.runWakeJob(now);
  await post(3, "/wake/photos", { challengeId: CID, sentAt: at(3).toISOString() });
  return {
    app,
    replies,
    wakeStore,
    post,
    release: () => post(4, "/wake/photos/failed", { challengeId: CID }),
    holdSend: () => {
      let open!: () => void;
      gate = new Promise<void>((resolve) => (open = resolve));
      return open;
    },
    breakSend: () => (broken = true),
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** "done" when the work finishes although the chat send is still held. */
const soon = (work: PromiseLike<unknown>) =>
  Promise.race([
    Promise.resolve(work).then(() => "done"),
    new Promise((resolve) => setTimeout(() => resolve("waiting"), 500)),
  ]);

type Setup = Awaited<ReturnType<typeof setup>>;

describe("the reply of a released wake photo is slow to send", () => {
  const work: [string, (t: Setup) => PromiseLike<unknown>][] = [
    ["the missed check-in job", (t) => t.app.runRoutineJob(at(5))],
    ["a routine button tap", (t) => t.post(5, "/routines/checkins", { routineId: "wake" })],
    ["an I-am-up tap", (t) => t.app.inject(wakeUp)],
    ["the wake job", (t) => t.app.runWakeJob(at(5))],
  ];
  const wakeUp = {
    method: "POST" as const,
    url: "/wake/up",
    headers: H,
    payload: { day: "2026-11-24" },
  };

  it.each(work)("does not hold up %s", async (_name, run) => {
    const t = await setup();
    const open = t.holdSend();
    const release = t.release();
    await settle();
    expect(await soon(run(t))).toBe("done");
    open();
    expect((await release).json()).toMatchObject({ ok: true, data: { released: true } });
  });

  it("sends the reply once, after the state change", async () => {
    const t = await setup();
    const open = t.holdSend();
    const release = t.release();
    await settle();
    open();
    await release;
    expect(t.replies).toEqual([{ key: "routine.wake_photo_retry", state: "sent" }]);
  });
});

describe("the reply of a released wake photo cannot be sent", () => {
  it("answers with an error, keeps the release and leaves the queues free", async () => {
    const t = await setup();
    t.breakSend();
    expect((await t.release()).statusCode).toBe(500);
    expect(t.wakeStore.get(CID)).toMatchObject({ state: "sent", unchecked: true });
    expect(await soon(t.app.runRoutineJob(at(5)))).toBe("done");
    expect(await soon(t.app.runWakeJob(at(5)))).toBe("done");
    expect(t.replies).toHaveLength(1);
  });
});
