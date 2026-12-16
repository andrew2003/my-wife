import { describe, expect, it } from "vitest";
import { chooseReviewNotes, countCleanWeekStreak, type TimelineFacts } from "../src/review-notes";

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
      "a clean streak of two weeks (two notes per list at most)",
      { cleanWeekStreak: 2 },
      ["all_done", "no_faults"],
      [],
    ],
    [
      "a clean streak of two weeks with faults",
      { cleanWeekStreak: 2, faultPoints: 1 },
      ["all_done", "clean_streak"],
      ["faults"],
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
    const n = chooseReviewNotes({ ...base, cleanWeekStreak: 3, faultPoints: 1 });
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

describe("timeline notes (ADR 0052)", () => {
  const block = (title: string, day: string, done: boolean, lateMinutes = 0) => ({
    title,
    day,
    done,
    lateMinutes,
  });
  const timeline = (over: Partial<TimelineFacts>): TimelineFacts => ({
    today: "2026-11-28",
    lateGraceMinutes: 5,
    wakeDays: [],
    blocks: [],
    ...over,
  });
  const days = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28"];
  const woke = (n: number) => days.slice(0, n).map((day) => ({ day, onTime: true }));
  const keys = (notes: { messageKey: string }[]) => notes.map((n) => n.messageKey.split(".").pop());

  it("an empty week has no timeline notes", () => {
    const n = chooseReviewNotes({
      ...base,
      open: true,
      planned: 0,
      completed: 0,
      timeline: timeline({}),
    });
    expect(keys(n.wentWell)).toEqual(["no_faults"]);
    expect(n.watchOut).toEqual([]);
  });

  it("no late block: wake and the most kept block lead, then the old keys, two at most", () => {
    const deep = days.map((d, i) => block("Deep", d, i < 5));
    const n = chooseReviewNotes({
      ...base,
      timeline: timeline({ wakeDays: woke(6), blocks: deep }),
    });
    expect(n.wentWell).toEqual([
      { messageKey: "schedule.review.well.wake_on_time", params: { days: 6, of: 6 } },
      {
        messageKey: "schedule.review.well.block_streak",
        params: { block: "Deep", days: 5, of: 6 },
      },
    ]);
    expect(n.watchOut).toEqual([]);
  });

  it("a missed wake check-in drops wake_on_time", () => {
    const wakeDays = woke(6).map((w, i) => ({ ...w, onTime: i !== 2 }));
    const n = chooseReviewNotes({ ...base, timeline: timeline({ wakeDays }) });
    expect(keys(n.wentWell)).toEqual(["all_done", "no_faults"]);
  });

  it("the block with the most kept days wins; a single kept day is not a streak", () => {
    const blocks = [
      ...days.slice(0, 3).map((d) => block("Study", d, true)),
      ...days.slice(0, 4).map((d, i) => block("Walk", d, i < 4)),
      block("Once", days[0]!, true),
    ];
    const n = chooseReviewNotes({ ...base, timeline: timeline({ blocks }) });
    expect(n.wentWell[0]).toEqual({
      messageKey: "schedule.review.well.block_streak",
      params: { block: "Walk", days: 4, of: 4 },
    });
  });

  it("several late blocks: the latest earlier day, then the longest late block today", () => {
    const blocks = [
      block("A", "2026-11-24", true, 30),
      block("B", "2026-11-26", true, 12),
      block("C", "2026-11-26", true, 20),
      block("D", "2026-11-28", true, 8),
      block("E", "2026-11-28", false, 20),
      block("F", "2026-11-27", true, 5),
    ];
    const n = chooseReviewNotes({ ...base, timeline: timeline({ blocks }) });
    expect(n.watchOut).toEqual([
      {
        messageKey: "schedule.review.watch.late_start",
        params: { weekday: "thursday", block: "C" },
      },
      { messageKey: "schedule.review.watch.late_today", params: { block: "E", minutes: 20 } },
    ]);
  });

  it("lateness inside the grace is not late", () => {
    const n = chooseReviewNotes({
      ...base,
      timeline: timeline({ blocks: [block("A", "2026-11-26", true, 5)] }),
    });
    expect(n.watchOut).toEqual([]);
  });

  it("only today late: late_today alone, then the old keys fill the cap", () => {
    const n = chooseReviewNotes({
      ...base,
      lateCount: 1,
      timeline: timeline({ blocks: [block("A", "2026-11-28", false, 20)] }),
    });
    expect(keys(n.watchOut)).toEqual(["late_today", "late"]);
  });
});
