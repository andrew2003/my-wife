import { describe, expect, it } from "vitest";
import { deriveBlockState, type StateInput } from "../src/day-blocks";

const MIN = 60_000;
const START = Date.parse("2026-12-16T02:00:00Z");
const END = START + 60 * MIN;

const input = (over: Partial<StateInput>): StateInput => ({
  nowMs: START - 10 * MIN,
  startMs: START,
  endMs: END,
  task: null,
  leave: false,
  ...over,
});

describe("deriveBlockState", () => {
  const table: [string, Partial<StateInput>, string, number | null][] = [
    ["before start, no task", {}, "upcoming", null],
    ["inside window, no task", { nowMs: START + 5 * MIN }, "in_progress", null],
    ["after end, no task", { nowMs: END + MIN }, "missed", null],
    [
      "planned task before start",
      { task: { state: "planned", startedAtMs: null, finishedEarly: false } },
      "upcoming",
      null,
    ],
    [
      "planned task, window open, not started",
      {
        nowMs: START + 20 * MIN,
        task: { state: "planned", startedAtMs: null, finishedEarly: false },
      },
      "in_progress",
      null,
    ],
    [
      "in progress, started 20 minutes in",
      {
        nowMs: START + 25 * MIN,
        task: { state: "in_progress", startedAtMs: START + 20 * MIN, finishedEarly: false },
      },
      "in_progress",
      20,
    ],
    [
      "planned task, window over",
      { nowMs: END + MIN, task: { state: "planned", startedAtMs: null, finishedEarly: false } },
      "missed",
      null,
    ],
    [
      "started on time",
      {
        nowMs: START + 10 * MIN,
        task: { state: "in_progress", startedAtMs: START, finishedEarly: false },
      },
      "in_progress",
      0,
    ],
    [
      "started 20 minutes late",
      {
        nowMs: START + 30 * MIN,
        task: { state: "in_progress", startedAtMs: START + 20 * MIN, finishedEarly: false },
      },
      "in_progress",
      20,
    ],
    [
      "done, started 7 minutes late",
      {
        nowMs: END + MIN,
        task: { state: "done", startedAtMs: START + 7 * MIN + 30_000, finishedEarly: false },
      },
      "done",
      7,
    ],
    [
      "done without a session",
      { nowMs: END + MIN, task: { state: "done", startedAtMs: null, finishedEarly: false } },
      "done",
      null,
    ],
    [
      "finished early",
      { nowMs: START + 30 * MIN, task: { state: "done", startedAtMs: START, finishedEarly: true } },
      "finished_early",
      0,
    ],
    [
      "skipped without leave",
      { nowMs: END + MIN, task: { state: "skipped", startedAtMs: null, finishedEarly: false } },
      "missed",
      null,
    ],
    [
      "skipped after starting 20 minutes late",
      {
        nowMs: END + MIN,
        task: { state: "skipped", startedAtMs: START + 20 * MIN, finishedEarly: false },
      },
      "missed",
      20,
    ],
    [
      "cancelled",
      { task: { state: "cancelled", startedAtMs: null, finishedEarly: false } },
      "missed",
      null,
    ],
    [
      "leave granted before start",
      { leave: true, task: { state: "skipped", startedAtMs: null, finishedEarly: false } },
      "leave_granted",
      null,
    ],
    ["leave granted wins over time", { leave: true, nowMs: END + MIN }, "leave_granted", null],
    ["exactly at start", { nowMs: START }, "in_progress", null],
    ["exactly at end", { nowMs: END }, "missed", null],
  ];
  it.each(table)("%s", (_name, over, state, late) => {
    expect(deriveBlockState(input(over))).toEqual({ state, minutesLate: late });
  });
});
