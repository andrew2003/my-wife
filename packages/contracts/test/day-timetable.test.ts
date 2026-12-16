import { describe, expect, it } from "vitest";
import {
  BlockStateSchema,
  DayTimetableResponseSchema,
  DaysQuerySchema,
  DaysResponseSchema,
} from "../src";

const occurrence = {
  id: "t1",
  state: "upcoming",
  startsAt: "2026-12-16T02:00:00.000Z",
  endsAt: "2026-12-16T03:00:00.000Z",
  minutesLate: null,
  routine: null,
};
const block = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  start: "09:00",
  end: "10:00",
  name: "Deep work",
  type: "task",
  displayType: "work",
  monitored: true,
  repeatDays: ["monday"],
  locked: true,
  pendingChange: null,
  occurrence,
  ...over,
});
const reply = (b: unknown) => ({
  ok: true,
  data: { date: "2026-12-16", dayOff: false, blocks: [b] },
});

describe("DayTimetableResponseSchema", () => {
  const table: [string, unknown, boolean][] = [
    ["task block", reply(block()), true],
    ["no occurrence id", reply(block({ occurrence: { ...occurrence, id: null } })), true],
    [
      "routine block",
      reply(
        block({
          type: "routine_block",
          occurrence: {
            ...occurrence,
            routine: { routineId: "lunch", checkinKind: "button", reminderAt: null },
          },
        }),
      ),
      true,
    ],
    ["unknown state", reply(block({ occurrence: { ...occurrence, state: "late" } })), false],
    ["negative lateness", reply(block({ occurrence: { ...occurrence, minutesLate: -1 } })), false],
    ["missing occurrence", reply(block({ occurrence: undefined })), false],
    [
      "bad check-in kind",
      reply(
        block({
          occurrence: {
            ...occurrence,
            routine: { routineId: "x", checkinKind: "qr", reminderAt: null },
          },
        }),
      ),
      false,
    ],
  ];
  it.each(table)("%s", (_n, value, ok) => {
    expect(DayTimetableResponseSchema.safeParse(value).success).toBe(ok);
  });

  it("lists the seven states", () => {
    expect(BlockStateSchema.options).toHaveLength(7);
  });
});

describe("DaysResponseSchema", () => {
  const entry = (over: Record<string, unknown> = {}) => ({
    date: "2026-12-16",
    dayOff: false,
    outcome: "all_done",
    blocks: [block()],
    ...over,
  });
  const reply = (days: unknown[]) => ({
    ok: true,
    data: { from: "2026-12-14", to: "2026-12-20", days },
  });
  const table: [string, unknown, boolean][] = [
    ["a day with blocks", reply([entry()]), true],
    [
      "a day off with none",
      reply([entry({ dayOff: true, outcome: "nothing_yet", blocks: [] })]),
      true,
    ],
    ["unknown outcome", reply([entry({ outcome: "great" })]), false],
    ["bad date", reply([entry({ date: "16/12" })]), false],
  ];
  it.each(table)("%s", (_n, value, ok) => {
    expect(DaysResponseSchema.safeParse(value).success).toBe(ok);
  });
  it("query needs two dates", () => {
    expect(DaysQuerySchema.safeParse({ from: "2026-12-14", to: "2026-12-20" }).success).toBe(true);
    expect(DaysQuerySchema.safeParse({ from: "2026-12-14" }).success).toBe(false);
  });
});
