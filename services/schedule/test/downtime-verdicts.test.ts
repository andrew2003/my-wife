import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import type { Outage } from "../src/outages";
import { createMemoryPlanStore, type PlanDeps } from "../src/plan";
import { recordRoutineCheckin, runMissedCheckinsForUser } from "../src/routine-commit";
import { createMemoryRoutineStore, type RoutineDeps } from "../src/routines";
import {
  applyPhotoGrade,
  createMemoryWakeStore,
  receiveWakePhoto,
  releaseWakePhoto,
  runWakeForUser,
  type WakeDeps,
} from "../src/wake";

const MINUTE = 60_000;
const DAY = "2026-12-21";
const SETTINGS_VALUES = {
  "routine.meals.level": "commit",
  "routine.wake.level": "commit",
  "routine.wake_grace_minutes": 10,
};
/** Monday in Asia/Ho_Chi_Minh: lunch 11:30-13:30 and wake at 06:00, both with 10 minutes grace. */
const WINDOWS = {
  meal: { start: "2026-12-21T04:30:00Z", deadline: "2026-12-21T06:40:00Z" },
  button: { start: "2026-12-20T23:00:00Z", deadline: "2026-12-20T23:10:00Z" },
  photo: { start: "2026-12-20T23:00:00Z", deadline: "2026-12-20T23:10:00Z" },
};
type Kind = keyof typeof WINDOWS;
const KINDS = Object.keys(WINDOWS) as Kind[];

function world(kind: Kind) {
  const events: EventEnvelope[] = [];
  const waived: string[] = [];
  const bus = { down: false };
  const clock = { now: new Date("2026-12-21T07:00:00Z") };
  const plan: PlanDeps = {
    store: createMemoryPlanStore(),
    publish: (e) => {
      if (bus.down && e.type === "routine.late_detected") throw new Error("bus down");
      events.push(e);
    },
    now: () => clock.now,
  };
  const store = createMemoryRoutineStore();
  const wake = createMemoryWakeStore();
  if (kind === "meal") store.markReminded("u1", `routine-commit-open-u1-lunch-${DAY}-13:30`);
  if (kind === "button") {
    const wakeAt = WINDOWS.button.start;
    store.putWakeAsk("u1", DAY, { wakeAt, graceMinutes: 10, excused: false });
  }
  if (kind === "photo") {
    wake.put({
      challengeId: "c1",
      userId: "u1",
      wakeAt: WINDOWS.photo.start,
      sentAt: WINDOWS.photo.start,
      challengeKey: "routine.wake_challenge.sink",
      windowEndsAt: "2026-12-20T23:40:00Z",
      state: "sent",
      receivedAt: null,
      grade: null,
      graceMinutes: 10,
    });
    wake.putDay("u1", DAY, "c1");
  }
  const deps = (outages: Outage[]) => {
    const shared = {
      outages,
      onOutageWaiver: (_u: string, routine: string, date: string) =>
        void waived.push(`${routine}:${date}`),
    };
    const routine: RoutineDeps = {
      plan,
      store,
      readSettings: async () => SETTINGS_VALUES,
      checkinsHeldSince: new Date(0),
      ...shared,
    };
    const photo: WakeDeps = {
      plan,
      store: wake,
      readSettings: routine.readSettings,
      generateChallenge: async () => null,
      sendPhotoRequest: async () => undefined,
      sendReply: async () => undefined,
      ...shared,
    };
    return { routine, photo };
  };
  const judge = async (outages: Outage[]) => {
    const d = deps(outages);
    if (kind === "photo") await runWakeForUser(d.photo, "u1", clock.now);
    else await runMissedCheckinsForUser(d.routine, "u1", clock.now);
  };
  /** The user checks in, taps or sends a passing photo 5 minutes after the deadline. */
  const actLate = async (outages: Outage[]) => {
    const d = deps(outages);
    const at = new Date(Date.parse(WINDOWS[kind].deadline) + 5 * MINUTE);
    clock.now = at;
    if (kind === "photo") {
      await receiveWakePhoto(d.photo, "u1", "c1", at);
      await applyPhotoGrade(d.photo, "c1", "pass");
    } else {
      const id = kind === "meal" ? "lunch" : "wake";
      await recordRoutineCheckin(d.routine, "u1", id, at, d.routine, DAY);
    }
  };
  const faults = () => events.filter((e) => e.type === "routine.late_detected").length;
  return { deps, judge, actLate, faults, waived, bus, clock, store, wake };
}

/** An outage given in minutes around the start or the deadline of the window. */
function outage(kind: Kind, from: ["start" | "deadline", number], to: typeof from): Outage {
  const at = ([anchor, minutes]: typeof from) =>
    new Date(Date.parse(WINDOWS[kind][anchor]) + minutes * MINUTE);
  return { from: at(from), to: at(to) };
}

const OUTAGES: Array<[string, (kind: Kind) => Outage[], number]> = [
  ["no outage", () => [], 1],
  ["down over the deadline", (k) => [outage(k, ["deadline", -5], ["deadline", 20])], 0],
  ["down for most of the window", (k) => [outage(k, ["start", -30], ["deadline", -1])], 0],
  ["down before the window", (k) => [outage(k, ["start", -120], ["start", -60])], 1],
  [
    "restarted between the deadline and the job tick",
    (k) => [outage(k, ["deadline", 0.2], ["deadline", 0.8])],
    1,
  ],
];

describe.each(KINDS)("%s: faults around platform outages", (kind) => {
  it.each(OUTAGES)("a silent user, %s", async (_name, outages, faults) => {
    const w = world(kind);
    await w.judge(outages(kind));
    expect(w.faults()).toBe(faults);
    expect(w.waived.length > 0).toBe(faults === 0);
  });

  it.each(OUTAGES)("a late action, %s", async (_name, outages, faults) => {
    const w = world(kind);
    await w.actLate(outages(kind));
    await w.judge(outages(kind));
    expect(w.faults()).toBe(faults);
    expect(w.waived.length > 0).toBe(faults === 0);
  });

  it("raises the fault after a restart when the publish failed while up", async () => {
    const w = world(kind);
    w.bus.down = true;
    await w.judge([]).catch(() => undefined);
    expect(w.faults()).toBe(0);
    w.bus.down = false;
    await w.judge([outage(kind, ["deadline", 10], ["deadline", 15])]);
    expect(w.faults()).toBe(1);
  });

  it("does not record a waived day as judged", async () => {
    const w = world(kind);
    await w.judge([outage(kind, ["start", 0], ["deadline", 1])]);
    expect(w.store.getWakeAsk("u1", DAY)?.judged).toBeUndefined();
    expect(w.wake.get("c1")?.judged).toBeUndefined();
  });
});

describe("a photo that was not accepted", () => {
  const covering = [outage("photo", ["deadline", -5], ["deadline", 20])];

  it.each(["unclear", "released"] as const)(
    "%s: the outage decides, as for no photo",
    async (how) => {
      for (const [outages, faults] of [
        [covering, 0],
        [[], 1],
      ] as const) {
        const w = world("photo");
        const d = w.deps([...outages]);
        w.clock.now = new Date("2026-12-20T23:01:00Z");
        await receiveWakePhoto(d.photo, "u1", "c1", w.clock.now);
        if (how === "unclear") await applyPhotoGrade(d.photo, "c1", "unclear");
        else await releaseWakePhoto(d.photo, "u1", "c1");
        // A released photo sent in time is our failure whether or not there was an outage.
        const expected = how === "released" ? 0 : faults;
        w.clock.now = new Date("2026-12-21T07:00:00Z");
        await w.judge([...outages]);
        expect(w.faults()).toBe(expected);
      }
    },
  );
});
