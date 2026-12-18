import { describe, expect, it } from "vitest";
import { SETTINGS } from "@my-wife/contracts";
import {
  createMemoryLedgerStore,
  createMemoryPlanStore,
  createMemoryRoutineStore,
  createMemorySessionStore,
  createMemoryWakeStore,
  createTimetableRows,
  seedDemoSchedule,
} from "../src/index";

/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
const NOW = new Date("2026-11-28T02:35:00.000Z");
const WORK = SETTINGS["schedule.pomodoro_work_minutes"].default;

function seed(runningSession?: boolean) {
  const store = createMemoryPlanStore();
  const sessions = createMemorySessionStore();
  seedDemoSchedule({
    store,
    stores: {
      sessions,
      wake: createMemoryWakeStore(),
      routines: createMemoryRoutineStore(),
      ledger: createMemoryLedgerStore(),
      timetableRows: createTimetableRows(),
    },
    userId: "u1",
    firstDay: "2026-11-23",
    now: () => NOW,
    locale: "en",
    weekId: "w1",
    runningSession,
  });
  const block = store
    .tasksOn("u1", "2026-11-28")
    .find((t) => t.window?.start === "09:00" && t.title === "Deep work block")!;
  return { block, sessions };
}

describe("demo focus session states", () => {
  it("leaves the current deep work block without a session, ready to start", () => {
    const { block, sessions } = seed();
    expect(block.state).toBe("planned");
    expect(sessions.all().filter((s) => s.taskId === block.id)).toEqual([]);
  });

  it("sizes the block so the bar reads 1 / 3 with the default pomodoro length", () => {
    const { block } = seed();
    expect(Math.ceil(block.estimatedMinutes / WORK)).toBe(3);
  });

  it("seeds a running session that follows the pomodoro settings, not the whole block", () => {
    const { block, sessions } = seed(true);
    const s = sessions.all().find((x) => x.taskId === block.id)!;
    expect(block.state).toBe("in_progress");
    expect(s.durationMinutes).toBe(WORK);
    expect(s.endedAt).toBeNull();
    expect(s.pomodoroIndex).toBe(1);
    expect(s.pomodoroCount).toBe(3);
  });
});
