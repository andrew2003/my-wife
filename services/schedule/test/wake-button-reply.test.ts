/** The reply to the I-am-up button never holds the routine queue (#1716). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const DAY = "2026-11-24";
// Wake 06:00 local (UTC+7) on 2026-11-24 is 23:00Z the day before.
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const at = (minutes: number) => new Date(WAKE_MS + minutes * 60_000);

async function setup() {
  let now = at(0);
  let open = () => {};
  let gate: Promise<void> | undefined = new Promise<void>((resolve) => (open = resolve));
  const replies: string[] = [];
  const events: EventEnvelope[] = [];
  const app = await createApp(config, {
    now: () => now,
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({
      "routine.wake.level": "commit",
      "routine.commit.wake": { method: "button", grace_minutes: 15, fault_weight: 3 },
    }),
    sendWakeMessage: async () => undefined,
    sendReply: async (_u, m) => {
      replies.push(m.key);
      // Only the first send is held: a later tap may send a reply of its own.
      const held = gate;
      gate = undefined;
      await held;
    },
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  await app.runWakeJob(now);
  const post = (minutes: number, url: string, payload: object) => {
    now = at(minutes);
    return app.inject({ method: "POST", url, headers: H, payload });
  };
  return {
    app,
    replies,
    events,
    post,
    press: (minutes: number, day = DAY) => post(minutes, "/wake/up", { day }),
    open: () => open(),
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

describe("a slow chat send after the I-am-up button", () => {
  const work: [string, (t: Setup) => PromiseLike<unknown>][] = [
    ["the check-in job", (t) => t.app.runRoutineJob(at(5))],
    ["a routine button tap", (t) => t.post(5, "/routines/checkins", { routineId: "wake" })],
    ["a second I-am-up tap", (t) => t.press(5)],
  ];
  const taps: [string, string, string][] = [
    ["today", DAY, "routine.wake_recorded_late"],
    ["an earlier day", "2026-11-20", "routine.wake_button_expired"],
  ];

  describe.each(taps)("for %s", (_tap, day, key) => {
    it.each(work)("does not hold up %s", async (_name, run) => {
      const t = await setup();
      const first = t.press(3, day);
      await settle();
      expect(t.replies).toEqual([key]);
      expect(await soon(run(t))).toBe("done");
      t.open();
      expect((await first).statusCode).toBe(200);
    });
  });

  it("answers one check-in once, however often the button is tapped meanwhile", async () => {
    const t = await setup();
    const taps = [t.press(3), t.press(4)];
    await settle();
    t.open();
    const results = await Promise.all(taps);
    expect(results.map((r) => r.json().data.recorded)).toEqual([true, false]);
    expect(t.replies).toEqual(["routine.wake_recorded_late"]);
    expect(t.events.filter((e) => e.type === "routine.checkin_recorded")).toHaveLength(1);
  });
});

describe("an I-am-up reply that cannot be sent", () => {
  it("keeps the check-in and answers the tap", async () => {
    const app = await createApp(config, {
      now: () => at(3),
      publish: () => undefined,
      readSettings: async () => ({ "routine.wake.level": "commit" }),
      sendReply: async () => {
        throw new Error("chat down");
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/wake/up",
      headers: H,
      payload: { day: DAY },
    });
    expect(res.json()).toMatchObject({ ok: true, data: { recorded: true } });
  });
});
