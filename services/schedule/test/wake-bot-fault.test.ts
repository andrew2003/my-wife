/** A delay or an outage on our side never counts against the user's morning. */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { buildDayBlocks } from "../src/day-blocks";
import { createApp } from "../src/index";
import { createMemoryRoutineStore } from "../src/routines";
import { dayOutcome } from "../src/routine-week";
import { buildStarterRoutines } from "../src/routines";
import { createMemoryWakeStore, type WakeChallenge } from "../src/wake";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// Wake 06:00 local (UTC+7) is 23:00Z the day before.
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const at = (minutes: number) => new Date(WAKE_MS + minutes * 60_000);
const WINDOW = "routine.wake_photo_window_minutes";
const GRACE = "routine.wake_grace_minutes";

async function setup(settings: Record<string, unknown> = {}) {
  const events: EventEnvelope[] = [];
  const replies: string[] = [];
  let now = at(0);
  let issued = 0;
  const app = await createApp(config, {
    now: () => now,
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({ "routine.wake.level": "commit", ...settings }),
    generateWakeChallenge: async () => ({
      challengeId: `7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a1${++issued}`,
      key: "routine.wake_challenge.sink",
      params: {},
    }),
    sendPhotoRequest: async () => {},
    sendReply: async (_u, message) => void replies.push(message.key),
  });
  const week = (
    await app.inject({
      method: "POST",
      url: "/weeks",
      headers: H,
      payload: { firstDay: "2026-11-23" },
    })
  ).json().data;
  const post = async (url: string, payload: object) =>
    (await app.inject({ method: "POST", url, headers: H, payload })).json();
  const id = () => `7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a1${issued}`;
  return {
    app,
    week,
    events,
    replies,
    setNow: (d: Date) => (now = d),
    send: async (d: Date) => {
      now = d;
      await app.runWakeJob(d);
    },
    photo: (d: Date) => post("/wake/photos", { challengeId: id(), sentAt: d.toISOString() }),
    failed: () => post("/wake/photos/failed", { challengeId: id() }),
    grade: (grade: string) =>
      post("/events/photo-graded", {
        id: `g-${id()}-${grade}`,
        type: "ai.photo_graded",
        occurredAt: now.toISOString(),
        userId: "u1",
        schemaVersion: 1,
        payload: { challengeId: id(), grade, gradedAt: now.toISOString() },
      }),
    today: async () =>
      (await app.inject({ method: "GET", url: "/wake/today", headers: H })).json().data.wake,
    faults: () => events.filter((e) => e.type === "routine.late_detected"),
  };
}

describe("a challenge we sent too late for a full window inside the grace", () => {
  it.each`
    case                                       | settings            | sent | photo | fault    | minutesLate
    ${"punctual send, photo inside the grace"} | ${{}}               | ${0} | ${9}  | ${false} | ${9}
    ${"window still fits the grace"}           | ${{}}               | ${5} | ${15} | ${false} | ${15}
    ${"sent at 06:09, replied at 06:18"}       | ${{}}               | ${9} | ${18} | ${false} | ${0}
    ${"first minute that no longer fits"}      | ${{}}               | ${6} | ${16} | ${false} | ${0}
    ${"long window, punctual send, slow user"} | ${{ [WINDOW]: 30 }} | ${0} | ${20} | ${true}  | ${20}
    ${"long window, late send"}                | ${{ [WINDOW]: 30 }} | ${1} | ${20} | ${false} | ${0}
    ${"longer grace still fits the late send"} | ${{ [GRACE]: 30 }}  | ${9} | ${18} | ${false} | ${18}
    ${"short grace, long window, slow user"}   | ${{ [GRACE]: 5 }}   | ${0} | ${8}  | ${true}  | ${8}
  `("$case", async ({ settings, sent, photo, fault, minutesLate }) => {
    const d = await setup(settings);
    await d.send(at(sent));
    d.setNow(at(photo));
    await d.photo(at(photo));
    await d.grade("pass");
    expect(d.faults()).toHaveLength(fault ? 1 : 0);
    expect(await d.today()).toMatchObject({ grade: "pass", minutesLate });
  });
});

describe("a photo our side could not check", () => {
  it("returns the challenge to sent and asks for the photo again", async () => {
    const d = await setup();
    await d.send(at(0));
    await d.photo(at(9));
    expect(await d.failed()).toEqual({ ok: true, data: { released: true } });
    expect(await d.today()).toMatchObject({ state: "sent" });
    expect(d.replies).toEqual(["routine.wake_photo_retry"]);
  });

  it("does not blame the user for the time of the second photo", async () => {
    const d = await setup({ [WINDOW]: 30 });
    await d.send(at(0));
    await d.photo(at(14));
    await d.failed();
    d.setNow(at(17));
    await d.photo(at(17));
    await d.grade("pass");
    expect(d.faults()).toHaveLength(0);
    expect(await d.today()).toMatchObject({ grade: "pass", minutesLate: 0 });
  });

  it("still faults a retry when the first photo was already past the grace", async () => {
    const d = await setup({ [WINDOW]: 30 });
    await d.send(at(0));
    await d.photo(at(20));
    await d.failed();
    d.setNow(at(22));
    await d.photo(at(22));
    await d.grade("pass");
    expect(d.faults()).toHaveLength(1);
  });

  it("leaves a graded challenge alone", async () => {
    const d = await setup();
    await d.send(at(0));
    await d.photo(at(2));
    await d.grade("pass");
    expect(await d.failed()).toEqual({ ok: true, data: { released: false } });
    expect(await d.today()).toMatchObject({ state: "graded" });
  });

  it("counts an ungraded photo as neither on time nor late in the weekly review", async () => {
    const d = await setup();
    await d.send(at(0));
    await d.photo(at(2));
    await d.grade("pass");
    const nextDay = 24 * 60;
    await d.send(at(nextDay));
    await d.photo(at(nextDay + 2));
    d.setNow(at(nextDay + 60));
    const res = await d.app.inject({
      method: "GET",
      url: `/weeks/${d.week.weekId ?? d.week.id ?? d.week.week.id}/review`,
      headers: H,
    });
    expect(res.body).toContain("well.wake_on_time");
  });
});

const challenge = (over: Partial<WakeChallenge>): WakeChallenge => ({
  challengeId: "c1",
  userId: "u1",
  wakeAt: at(0).toISOString(),
  sentAt: at(0).toISOString(),
  challengeKey: "routine.wake_challenge.sink",
  windowEndsAt: at(10).toISOString(),
  state: "sent",
  receivedAt: null,
  grade: null,
  ...over,
});

describe("an ungraded or excused morning", () => {
  const received = { state: "received" as const, receivedAt: at(3).toISOString() };
  it.each`
    case                            | over                   | outcome   | block
    ${"photo awaiting its grade"}   | ${received}            | ${"none"} | ${"done"}
    ${"unchecked and not resent"}   | ${{ unchecked: true }} | ${"none"} | ${"done"}
    ${"sent late and not answered"} | ${{ excused: true }}   | ${"none"} | ${"done"}
    ${"sent in time, not answered"} | ${{}}                  | ${"late"} | ${"missed"}
  `("$case", ({ over, outcome, block }) => {
    const wakeStore = createMemoryWakeStore();
    wakeStore.put(challenge(over));
    wakeStore.putDay("u1", "2026-11-24", "c1");
    const routineStore = createMemoryRoutineStore();
    const raw = { "routine.wake.level": "commit" };
    const def = {
      ...buildStarterRoutines(raw).find((r) => r.id === "wake")!,
      userId: "u1",
      commit: { method: "photo_challenge" as const, graceMinutes: 15, weight: 1 },
    };
    const now = at(120);
    expect(
      dayOutcome(
        { wakeStore, routineStore, sleepStore: { get: () => undefined } as never },
        def as never,
        raw,
        "2026-11-24",
        now,
      ),
    ).toBe(outcome);
    const [row] = buildDayBlocks(
      {
        tasksOn: () => [],
        sessionsOf: () => [],
        leaves: () => [],
        routineStore,
        wakeStore,
      },
      "u1",
      "2026-11-24",
      [{ type: "routine_block", name: "Wake", start: "06:00", end: "06:30" } as never],
      raw,
      now,
    );
    expect(row!.occurrence).toMatchObject({ state: block, minutesLate: null });
  });
});
