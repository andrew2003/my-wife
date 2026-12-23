import { describe, expect, it } from "vitest";
import { buildDayBlocks } from "../src/day-blocks";
import type { Outage } from "../src/outages";
import { seedRoutineDefs } from "../src/routine-defs";
import { routineStreak, weekMarks, type WeekFacts } from "../src/routine-week";
import { createMemoryRoutineStore } from "../src/routines";
import { createMemorySleepStore } from "../src/sleep";
import { createMemoryWakeStore } from "../src/wake";

const RAW = { "routine.meals.level": "commit", "routine.wake_grace_minutes": 10 };
const NOW = new Date("2026-12-23T01:00:00Z");
const def = seedRoutineDefs("u1", RAW, new Date("2026-12-14T00:00:00Z")).find(
  (d) => d.id === "lunch",
)!;
/** Down over the whole lunch of Tuesday 2026-12-22 (local). */
const OUTAGE: Outage = {
  from: new Date("2026-12-22T04:00:00Z"),
  to: new Date("2026-12-22T07:00:00Z"),
};

function facts(outages: Outage[], tuesdayCheckin?: string): WeekFacts {
  const routineStore = createMemoryRoutineStore();
  routineStore.putCheckin("u1", "lunch", "2026-12-21", "2026-12-21T05:00:00Z");
  if (tuesdayCheckin) routineStore.putCheckin("u1", "lunch", "2026-12-22", tuesdayCheckin);
  return {
    routineStore,
    wakeStore: createMemoryWakeStore(),
    sleepStore: createMemorySleepStore(),
    outages,
  };
}

const LATE = "2026-12-22T07:00:00Z";

describe("a day excused by an outage", () => {
  it.each([
    ["missed, no outage", [], undefined, "late", 0],
    ["missed during an outage", [OUTAGE], undefined, "none", 1],
    ["checked in late after an outage", [OUTAGE], LATE, "none", 1],
    ["checked in on time", [OUTAGE], "2026-12-22T05:00:00Z", "kept", 2],
  ])("%s", (_name, outages, checkin, mark, streak) => {
    const f = facts(outages, checkin);
    const marks = weekMarks(f, def, "commit", RAW, ["2026-12-22"], NOW);
    expect(marks[0]?.mark).toBe(mark);
    expect(routineStreak(f, def, "commit", RAW, NOW)).toBe(streak);
  });

  it.each([
    ["no outage", [], undefined, "missed", true],
    ["missed during an outage", [OUTAGE], undefined, "done", false],
    ["checked in late after an outage", [OUTAGE], LATE, "done", false],
  ])("day strip, %s", (_name, outages, checkin, state, late) => {
    const f = facts(outages, checkin);
    const [block] = buildDayBlocks(
      { tasksOn: () => [], sessionsOf: () => [], leaves: () => [], ...f },
      "u1",
      "2026-12-22",
      [{ id: "r", type: "routine_block", title: "Lunch", start: "11:30", end: "13:30" } as never],
      RAW,
      NOW,
    );
    expect(block?.occurrence.state).toBe(state);
    expect(block?.late).toBe(late);
    if (!late) expect(block?.occurrence.minutesLate).toBeNull();
  });
});
