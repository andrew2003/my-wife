import { describe, expect, it } from "vitest";
import { chooseReviewNotes, countCleanWeekStreak } from "../src/review-notes";

const base = {
  open: false,
  planned: 5,
  completed: 5,
  openTasks: 0,
  carried: 0,
  lateCount: 0,
  faultPoints: 0,
  scaleMax: 10,
  cleanWeekStreak: 1,
  overspentExcessVnd: 0,
  overranCount: 0,
};

describe("chooseReviewNotes", () => {
  const cases: [string, Partial<typeof base>, string[], string[]][] = [
    ["a perfect closed week", {}, ["all_done", "no_faults"], []],
    ["no tasks planned", { planned: 0, completed: 0 }, ["no_faults"], []],
    [
      "unfinished tasks of an open week are not a warning",
      { open: true, completed: 3, openTasks: 2 },
      ["no_faults"],
      [],
    ],
    [
      "unfinished tasks of a closed week",
      { completed: 3, openTasks: 1, carried: 1 },
      ["no_faults"],
      ["tasks_unfinished"],
    ],
    ["late starts", { lateCount: 2 }, ["all_done", "no_faults"], ["late"]],
    ["some fault points", { faultPoints: 3 }, ["all_done"], ["faults"]],
    ["fault points at the scale maximum", { faultPoints: 10 }, ["all_done"], ["faults_at_max"]],
    [
      "fault points over a custom scale",
      { faultPoints: 4, scaleMax: 4 },
      ["all_done"],
      ["faults_at_max"],
    ],
    [
      "a clean streak of two weeks",
      { cleanWeekStreak: 2 },
      ["all_done", "no_faults", "clean_streak"],
      [],
    ],
    ["overspending", { overspentExcessVnd: 1000 }, ["all_done", "no_faults"], ["overspent"]],
    ["overran estimates", { overranCount: 2 }, ["all_done", "no_faults"], ["estimates_overran"]],
  ];
  it.each(cases)("%s", (_n, over, well, watch) => {
    const notes = chooseReviewNotes({ ...base, ...over });
    expect(notes.wentWell.map((n) => n.messageKey)).toEqual(
      well.map((k) => `schedule.review.well.${k}`),
    );
    expect(notes.watchOut.map((n) => n.messageKey)).toEqual(
      watch.map((k) => `schedule.review.watch.${k}`),
    );
  });

  it("carries parameters", () => {
    const n = chooseReviewNotes({ ...base, lateCount: 2, faultPoints: 3, cleanWeekStreak: 3 });
    expect(n.watchOut.find((x) => x.messageKey.endsWith(".late"))?.params).toEqual({ count: 2 });
    expect(n.watchOut.find((x) => x.messageKey.endsWith(".faults"))?.params).toEqual({
      points: 3,
      max: 10,
    });
  });
  it("reports the streak weeks", () => {
    const n = chooseReviewNotes({ ...base, cleanWeekStreak: 3 });
    expect(n.wentWell.find((x) => x.messageKey.endsWith(".clean_streak"))?.params).toEqual({
      weeks: 3,
    });
  });
});

describe("countCleanWeekStreak", () => {
  const week = (firstDay: string, closed = true, points = 0) => ({ firstDay, closed, points });
  const cases: [string, string, boolean, ReturnType<typeof week>[], number][] = [
    ["no history, open week", "2026-11-30", false, [], 0],
    [
      "two clean closed weeks before an open week",
      "2026-11-30",
      false,
      [week("2026-11-16"), week("2026-11-23")],
      2,
    ],
    [
      "a fault week breaks the chain",
      "2026-11-30",
      false,
      [week("2026-11-16"), week("2026-11-23", true, 2)],
      0,
    ],
    ["a gap breaks the chain", "2026-11-30", false, [week("2026-11-09"), week("2026-11-23")], 1],
    [
      "a closed reviewed week counts",
      "2026-11-23",
      true,
      [week("2026-11-16"), week("2026-11-23")],
      2,
    ],
    [
      "a closed reviewed week with faults",
      "2026-11-23",
      true,
      [week("2026-11-16"), week("2026-11-23", true, 1)],
      0,
    ],
    [
      "an unclosed earlier week stops the chain",
      "2026-11-30",
      false,
      [week("2026-11-23", false)],
      0,
    ],
  ];
  it.each(cases)("%s", (_n, firstDay, closed, weeks, expected) => {
    expect(countCleanWeekStreak(firstDay, closed, weeks)).toBe(expected);
  });
});
