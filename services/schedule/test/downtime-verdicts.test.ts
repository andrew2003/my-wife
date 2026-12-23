import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createMemoryPlanStore, type PlanDeps } from "../src/plan";
import { runMissedCheckinsForUser } from "../src/routine-commit";
import { createMemoryRoutineStore, type RoutineDeps } from "../src/routines";
import { createMemoryWakeStore, runWakeForUser } from "../src/wake";

const at = (iso: string) => new Date(iso);
/** Monday 2026-12-21 in Asia/Ho_Chi_Minh: 06:00 wake, lunch window ending 13:00. */
const WAKE_AT = "2026-12-20T23:00:00.000Z";
const SETTINGS_VALUES = {
  "routine.meals.level": "commit",
  "routine.wake.level": "commit",
  "routine.wake_grace_minutes": 10,
};
const NOW = at("2026-12-21T07:00:00Z");

function deps(runningSince: string) {
  const events: EventEnvelope[] = [];
  const plan: PlanDeps = {
    store: createMemoryPlanStore(),
    publish: (e) => void events.push(e),
    now: () => NOW,
  };
  const store = createMemoryRoutineStore();
  const routine: RoutineDeps = {
    plan,
    store,
    readSettings: async () => SETTINGS_VALUES,
    checkinsHeldSince: new Date(0),
    runningSince: at(runningSince),
  };
  const late = () => events.filter((e) => e.type === "routine.late_detected").map((e) => e.id);
  return { plan, store, routine, events, late };
}

describe("a deadline that passed while the service was not running", () => {
  const seenLunch = "routine-commit-open-u1-lunch-2026-12-21-13:30";

  it.each([
    ["no fault when the service started after it", "2026-12-21T06:50:00Z", 0],
    ["a fault when the service was up for it", "2026-12-21T05:30:00Z", 1],
  ])("meal check-in: %s", async (_name, since, faults) => {
    const d = deps(since);
    d.store.markReminded("u1", seenLunch);
    await runMissedCheckinsForUser(d.routine, "u1", NOW);
    expect(d.late().filter((id) => id.includes("-lunch-"))).toHaveLength(faults);
  });

  it.each([
    ["no fault when the service started after it", "2026-12-21T06:30:00Z", 0],
    ["a fault when the service was up for it", "2026-12-20T22:00:00Z", 1],
  ])("I-am-up button: %s", async (_name, since, faults) => {
    const d = deps(since);
    d.store.putWakeAsk("u1", "2026-12-21", { wakeAt: WAKE_AT, graceMinutes: 10, excused: false });
    await runMissedCheckinsForUser(d.routine, "u1", NOW);
    expect(d.late().filter((id) => id.includes("wake"))).toHaveLength(faults);
  });

  it.each([
    ["no fault when the service started after it", "2026-12-21T06:30:00Z", 0],
    ["a fault when the service was up for it", "2026-12-20T22:00:00Z", 1],
  ])("wake photo: %s", async (_name, since, faults) => {
    const d = deps(since);
    const wake = createMemoryWakeStore();
    wake.put({
      challengeId: "c1",
      userId: "u1",
      wakeAt: WAKE_AT,
      sentAt: WAKE_AT,
      challengeKey: "routine.wake_challenge.sink",
      windowEndsAt: "2026-12-20T23:10:00.000Z",
      state: "sent",
      receivedAt: null,
      grade: null,
      graceMinutes: 10,
    });
    wake.putDay("u1", "2026-12-21", "c1");
    await runWakeForUser(
      {
        plan: d.plan,
        store: wake,
        readSettings: d.routine.readSettings,
        generateChallenge: async () => null,
        sendPhotoRequest: async () => undefined,
        sendReply: async () => undefined,
        runningSince: d.routine.runningSince,
      },
      "u1",
      NOW,
    );
    expect(d.late()).toHaveLength(faults);
  });
});
