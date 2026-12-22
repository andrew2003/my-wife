import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import en from "../locales/en.json";
import vi_ from "../locales/vi.json";
import { ScheduleView, type ScheduleViewProps } from "../components/schedule-view";
import {
  blockKind,
  weekKind,
  blockNote,
  canAskLeave,
  canFinishEarly,
  finishEarly,
  gridRange,
  loadDay,
  loadDays,
  loadScheduleSettings,
  loadSyncChips,
  monitoringText,
  monthGrid,
  parseTab,
  performAction,
  remarkFacts,
  repeatText,
  requestLeave,
  weekDaysOf,
  weekStart,
  type DayBlock,
} from "../lib/schedule-screen";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ID = "22222222-2222-4222-8222-222222222222";
const ROW = "33333333-3333-4333-8333-333333333333";
const ZONE = "Asia/Ho_Chi_Minh";

const block = (over: Record<string, unknown> = {}, occ: Record<string, unknown> = {}): DayBlock =>
  ({
    id: ROW,
    start: "09:00",
    end: "10:30",
    name: "Deep work block",
    type: "task",
    displayType: "work",
    monitored: true,
    repeatDays: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
    locked: false,
    pendingChange: null,
    occurrence: {
      id: ID,
      state: "in_progress",
      startsAt: "2026-11-28T02:00:00.000Z",
      endsAt: "2026-11-28T03:30:00.000Z",
      minutesLate: null,
      routine: null,
      ...occ,
    },
    ...over,
  }) as DayBlock;

describe("calendar helpers", () => {
  it("parses the tab and defaults to today", () => {
    expect(parseTab("review")).toBe("review");
    expect(parseTab("month")).toBe("month");
    expect(parseTab("nope")).toBe("today");
    expect(parseTab(undefined)).toBe("today");
  });
  it("finds the week of a day from the week start setting", () => {
    expect(weekStart("2026-11-28", "monday")).toBe("2026-11-23");
    expect(weekStart("2026-11-28", "sunday")).toBe("2026-11-22");
    expect(weekDaysOf("2026-11-28", "monday")).toEqual([
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
      "2026-11-28",
      "2026-11-29",
    ]);
  });
  it("builds a 42-day month grid that starts on the week start", () => {
    const grid = monthGrid("2026-11-28", "monday");
    expect(grid).toHaveLength(42);
    expect(grid[0]).toBe("2026-10-26");
    expect(grid[41]).toBe("2026-12-06");
    expect(gridRange("2026-11-28", "monday")).toEqual({ from: "2026-10-26", to: "2026-12-06" });
  });
});

describe("block presentation", () => {
  it("maps each state to a row style", () => {
    expect(blockKind("done")).toBe("done");
    expect(blockKind("finished_early")).toBe("done");
    expect(blockKind("missed")).toBe("late");
    expect(blockKind("leave_granted")).toBe("late");
    expect(blockKind("in_progress")).toBe("now");
    expect(blockKind("upcoming")).toBe("next");
  });
  it("writes the sub-line of a task block", () => {
    expect(blockNote(block({}, { state: "upcoming" }), ZONE)).toEqual({
      key: "schedule.note.minutes_monitored",
      params: { minutes: 90 },
    });
    expect(
      blockNote(
        block({ monitored: false, start: "14:00", end: "15:00" }, { state: "upcoming" }),
        ZONE,
      ),
    ).toEqual({ key: "schedule.note.minutes", params: { minutes: 60 } });
    expect(
      blockNote(block({ monitored: false }, { state: "missed", minutesLate: 20 }), ZONE),
    ).toEqual({ key: "schedule.note.late", params: { minutes: 20 } });
    expect(blockNote(block({}, { state: "leave_granted" }), ZONE)?.key).toBe(
      "schedule.note.leave_requested",
    );
  });
  it("writes the sub-line of a routine block", () => {
    const routine = (checkinKind: string, reminderAt: string | null, state: string, late = 0) =>
      block(
        { type: "routine_block", start: checkinKind === "reminder_only" ? "12:00" : "06:30" },
        {
          state,
          minutesLate: late,
          startsAt: "2026-11-27T23:30:00.000Z",
          routine: { routineId: "r", checkinKind, reminderAt },
        },
      );
    expect(blockNote(routine("wake_photo", "2026-11-27T23:30:00.000Z", "done"), ZONE)).toEqual({
      key: "schedule.note.routine_on_time",
      params: {},
    });
  });
  // Lunch is reminder_only at 11:30; going to bed has no check-in and a reminder at 22:30.
  it.each([
    ["reminder_only", "2026-11-28T04:30:00.000Z", "12:00", "routine_reminder", {}, "reminder_only"],
    ["reminder_only", null, "12:00", "routine_reminder", {}, "reminder_only"],
    ["none", "2026-11-28T15:30:00.000Z", "23:00", "reminder_at", { time: "22:30" }, "reminder_at"],
    [
      "button",
      "2026-11-28T15:30:00.000Z",
      "23:00",
      "reminder_at",
      { time: "22:30" },
      "reminder_at",
    ],
    ["none", null, "23:00", "routine", {}, "none"],
  ])(
    "writes the sub-line and monitoring of a %s routine (reminder %s)",
    (checkinKind, reminderAt, start, note, params, monitoring) => {
      const b = block(
        { type: "routine_block", start, monitored: false },
        { state: "upcoming", routine: { routineId: "r", checkinKind, reminderAt } },
      );
      expect(blockNote(b, ZONE)).toEqual({ key: `schedule.note.${note}`, params });
      expect(monitoringText(b, { hasCamera: true, supervision: "full", zone: ZONE })).toEqual({
        key: `schedule.monitoring.${monitoring}`,
        params,
      });
    },
  );
  it.each([
    ["done", 0, "done"],
    ["done", null, "done"],
    ["done", 5, "late"],
    ["finished_early", 0, "done"],
    ["missed", null, "late"],
    ["in_progress", 5, "now"],
    ["upcoming", null, "next"],
  ] as const)("colours a week block %s with %s minutes late as %s", (state, late, kind) => {
    expect(weekKind(block({}, { state, minutesLate: late }).occurrence)).toBe(kind);
  });
  it("writes the monitoring line", () => {
    const ctx = { hasCamera: true, supervision: "full", zone: ZONE };
    expect(monitoringText(block(), ctx).key).toBe("schedule.monitoring.camera_on_device");
    expect(monitoringText(block(), { ...ctx, hasCamera: false }).key).toBe(
      "schedule.monitoring.without_camera",
    );
    expect(monitoringText(block(), { ...ctx, supervision: "light" }).key).toBe(
      "schedule.monitoring.without_camera",
    );
    expect(monitoringText(block({ monitored: false }), ctx).key).toBe("schedule.monitoring.none");
    const wake = block(
      { type: "routine_block" },
      { routine: { routineId: "r", checkinKind: "wake_photo", reminderAt: null } },
    );
    expect(monitoringText(wake, ctx).key).toBe("schedule.monitoring.wake_photo");
  });
  it("writes the repeat line", () => {
    const all = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
    expect(repeatText(all)).toEqual({ key: "schedule.repeat.every_day", params: {} });
    expect(repeatText(all.slice(0, 6))).toEqual({
      key: "schedule.repeat.range",
      params: { from: "mon", to: "sat" },
    });
    expect(repeatText(["monday", "wednesday", "friday"])).toEqual({
      key: "schedule.repeat.list",
      params: { days: "mon,wed,fri" },
    });
    expect(repeatText([]).key).toBe("schedule.repeat.none");
  });
  it("offers finish early on a running task and leave on a task not started", () => {
    const now = Date.parse("2026-11-28T02:35:00Z");
    expect(canFinishEarly(block())).toBe(true);
    expect(canFinishEarly(block({}, { state: "upcoming" }))).toBe(false);
    expect(canAskLeave(block({}, { state: "in_progress" }), now)).toBe(false);
    expect(
      canAskLeave(block({}, { state: "upcoming", startsAt: "2026-11-28T05:00:00.000Z" }), now),
    ).toBe(true);
    expect(canAskLeave(block({}, { state: "missed" }), now)).toBe(false);
    expect(
      canAskLeave(
        block(
          { type: "routine_block" },
          { state: "upcoming", startsAt: "2026-11-28T05:00:00.000Z" },
        ),
        now,
      ),
    ).toBe(false);
  });
});

describe("loaders", () => {
  it("reads zone, week start and supervision with defaults on failure", async () => {
    const ok = vi.fn(async () =>
      json(200, {
        ok: true,
        data: {
          values: {
            "calendar.time_zone": "Asia/Tokyo",
            "calendar.week_start_day": "sunday",
            "monitor.supervision_level": "light",
          },
        },
      }),
    );
    expect(await loadScheduleSettings(ok)).toEqual({
      timeZone: "Asia/Tokyo",
      weekStartDay: "sunday",
      supervision: "light",
    });
    const down = vi.fn(async () => json(500, { ok: false }));
    expect((await loadScheduleSettings(down)).weekStartDay).toBe("monday");
  });
  it("reads one day and a range through the schedule routes", async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.includes("/days?")
        ? json(200, { ok: true, data: { from: "2026-11-01", to: "2026-12-12", days: [] } })
        : json(200, { ok: true, data: { date: "2026-11-28", dayOff: false, blocks: [block()] } }),
    );
    const day = await loadDay("2026-11-28", fetcher);
    expect(day.status).toBe("ready");
    expect(fetcher).toHaveBeenCalledWith("/api/timetable-rows/day/2026-11-28", expect.anything());
    const days = await loadDays({ from: "2026-11-01", to: "2026-12-12" }, fetcher);
    expect(days.status).toBe("ready");
    expect(fetcher).toHaveBeenCalledWith(
      "/api/timetable-rows/days?from=2026-11-01&to=2026-12-12",
      expect.anything(),
    );
  });
  it("is an error for a bad body or a failed route", async () => {
    expect(
      (
        await loadDay(
          "2026-11-28",
          vi.fn(async () => json(200, { ok: true })),
        )
      ).status,
    ).toBe("error");
    expect(
      (
        await loadDays(
          { from: "a", to: "b" },
          vi.fn(async () => json(500, {})),
        )
      ).status,
    ).toBe("error");
  });
  it("reads the calendar chips from both sync routes", async () => {
    const fetcher = vi.fn(async (url: string) =>
      url === "/api/sync/status"
        ? json(200, {
            ok: true,
            data: {
              links: [
                {
                  target: "calendar",
                  state: "ready",
                  lastSyncedAt: "2026-11-28T02:01:00.000Z",
                  maskTitles: false,
                },
              ],
            },
          })
        : json(200, {
            ok: true,
            data: {
              google: {
                connected: true,
                lastSyncedAt: "2026-11-28T02:01:00.000Z",
                lastResult: "ok",
                accountLabel: null,
              },
              apple: { connected: false, lastSyncedAt: null, lastResult: null, accountLabel: null },
              nextAutoSyncAt: null,
            },
          }),
    );
    const chips = await loadSyncChips(fetcher);
    expect(chips.status).toBe("ready");
    if (chips.status === "ready") {
      expect(chips.data.google).toEqual({
        connected: true,
        lastSyncedAt: "2026-11-28T02:01:00.000Z",
      });
      expect(chips.data.apple.connected).toBe(false);
    }
  });
});

describe("block actions", () => {
  it("posts finish early with the occurrence id", async () => {
    const fetcher = vi.fn(async () =>
      json(200, { ok: true, data: { task: { id: ID }, session: null } }),
    );
    expect(await finishEarly(ID, fetcher)).toEqual({ ok: true });
    expect(fetcher).toHaveBeenCalledWith(`/api/tasks/${ID}/finish-early`, { method: "POST" });
  });
  it("posts the leave reason and trims it", async () => {
    const fetcher = vi.fn(async () => json(200, { ok: true, data: {} }));
    expect(await requestLeave(ID, " meeting ", fetcher)).toEqual({ ok: true });
    expect(fetcher).toHaveBeenCalledWith(`/api/tasks/${ID}/leave`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "meeting" }),
    });
  });
  it("maps refusals to locale keys", async () => {
    const refuse = (code: string, details?: unknown) =>
      vi.fn(async () => json(409, { ok: false, error: { code, details } }));
    expect(await finishEarly(ID, refuse("schedule.finish_early_subtasks_open"))).toEqual({
      ok: false,
      errorKey: "schedule.error.finish_early_subtasks_open",
      params: {},
    });
    expect(
      await requestLeave(ID, "x", refuse("schedule.leave_limit_reached", { limit: 2 })),
    ).toEqual({
      ok: false,
      errorKey: "schedule.error.leave_limit_reached",
      params: { limit: 2 },
    });
    expect(
      (
        await requestLeave(
          ID,
          "x",
          vi.fn(async () => json(500, {})),
        )
      ).ok,
    ).toBe(false);
  });
  it("does not send an empty reason", async () => {
    const fetcher = vi.fn();
    expect((await requestLeave(ID, "   ", fetcher)).ok).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("companion facts", () => {
  it("sends the tasks of today and the block after the running one", () => {
    const blocks = [
      block({ start: "06:30" }, { state: "done" }),
      block({ start: "09:00", name: "Deep" }, { state: "in_progress" }),
      block({ start: "12:00", name: "Lunch" }, { state: "upcoming" }),
    ];
    expect(remarkFacts(blocks, 5)).toEqual({ tasksToday: 5, nextBlock: "Lunch" });
    expect(remarkFacts([blocks[0]!], 5)).toBeNull();
    expect(remarkFacts(blocks, null)).toBeNull();
  });
});

const STATE = {
  settings: { timeZone: ZONE, weekStartDay: "monday" as const, supervision: "full" },
};

function props(over: Partial<ScheduleViewProps> = {}): ScheduleViewProps {
  const today = "2026-11-28";
  const days = weekDaysOf(today, "monday").map((date) => ({
    date,
    dayOff: false,
    outcome: date < today ? ("all_done" as const) : ("nothing_yet" as const),
    blocks: [block({}, { state: "upcoming" })],
  }));
  const blocks = [
    block(
      {
        id: "a",
        start: "06:30",
        end: "06:30",
        name: "Wake up and take a photo",
        type: "routine_block",
        monitored: false,
      },
      {
        id: null,
        state: "done",
        minutesLate: 0,
        routine: {
          routineId: "w",
          checkinKind: "wake_photo",
          reminderAt: "2026-11-27T23:30:00.000Z",
        },
      },
    ),
    block({ id: "b" }, {}),
    block(
      {
        id: "c",
        start: "12:00",
        end: "13:00",
        name: "Lunch",
        type: "routine_block",
        monitored: false,
      },
      {
        id: null,
        state: "upcoming",
        startsAt: "2026-11-28T05:00:00.000Z",
        routine: {
          routineId: "l",
          checkinKind: "reminder_only",
          reminderAt: "2026-11-28T05:00:00.000Z",
        },
      },
    ),
    block(
      { id: "d", start: "14:00", end: "15:00", name: "Study English", monitored: false },
      {
        state: "upcoming",
        startsAt: "2026-11-28T07:00:00.000Z",
        endsAt: "2026-11-28T08:00:00.000Z",
      },
    ),
  ];
  return {
    locale: "en",
    tab: "today",
    today,
    nowMs: Date.parse("2026-11-28T02:35:00Z"),
    settings: STATE.settings,
    hasCamera: true,
    day: { status: "ready", data: { date: today, dayOff: false, blocks } },
    days: { status: "ready", data: { from: "2026-11-01", to: "2026-12-12", days } },
    chips: {
      status: "ready",
      data: {
        google: { connected: true, lastSyncedAt: "2026-11-28T02:01:00.000Z" },
        apple: { connected: false, lastSyncedAt: null },
      },
    },
    review: { status: "loading" },
    selectedId: null,
    closed: null,
    actionError: null,
    pending: false,
    onTab: () => {},
    onSelect: () => {},
    onFinishEarly: () => {},
    onLeave: () => {},
    onRetryDay: () => {},
    onRetryReview: () => {},
    ...over,
  };
}
const render = (p: ScheduleViewProps) => renderToStaticMarkup(createElement(ScheduleView, p));

describe("ScheduleView today tab", () => {
  it("shows only the timetable: strip, day card, running card, details, fault card slot", () => {
    const html = render(props());
    expect(html).toContain("Schedule");
    expect(html).toContain("Saturday, 28 November");
    expect(html).toContain("lunar 20th of the 10th month");
    expect(html).toContain("Wake up and take a photo");
    expect(html).toContain("Routine · on time");
    expect(html).toContain("Routine · reminder");
    expect(html).toContain("In progress");
    expect(html).toContain("55:00");
    expect(html).not.toContain("24:59");
    expect(html).toContain("Finish early");
    expect(html).not.toContain("Ask for leave");
    expect(html).toContain("Details · Deep work block");
    expect(html).toContain("Mon – Sat");
    expect(html).toContain("Camera, on device");
    expect(html).toContain("Google Calendar · synced 09:01");
    expect(html).toContain("Apple Calendar · not connected");
    expect(html).toContain("Open in calendar");
    expect(html).toContain('href="/schedule/timetable"');
    expect(html).toContain('href="/schedule/calendar"');
    expect(html).toContain(`href="/schedule/focus?taskId=${ID}"`);
    expect(html).toContain("The camera is analysed on your device only");
  });
  it("uses Mon..Sun and Done in English, never the outcome dot on today", () => {
    const html = render(props());
    for (const d of ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]) expect(html).toContain(d);
    expect(html).not.toContain(">T2<");
    expect(html).toContain(">Done<");
    expect(html).toContain('data-day="2026-11-28" data-today="true" data-dot="today"');
    expect(html).toContain('data-day="2026-11-27" data-today="false" data-dot="all_done"');
  });
  it("hides the camera note and Open in calendar when they do not apply", () => {
    const base = props();
    const html = render(
      props({
        day: {
          status: "ready",
          data: {
            date: base.today,
            dayOff: false,
            blocks: [block({ monitored: false })],
          },
        },
        chips: {
          status: "ready",
          data: {
            google: { connected: false, lastSyncedAt: null },
            apple: { connected: false, lastSyncedAt: null },
          },
        },
      }),
    );
    expect(html).not.toContain("camera is analysed");
    expect(html).not.toContain("Open in calendar");
    expect(html).toContain("Google Calendar · not connected");
  });
  it("offers Ask for leave only on a block not started and no Undo after an action", () => {
    const html = render(props({ selectedId: "d" }));
    expect(html).toContain("Ask for leave");
    expect(html).not.toContain(">Finish early<");
    expect(render(props({ selectedId: "c" }))).not.toContain("Ask for leave");
    expect(html).not.toContain("Undo");
    const closed = render(props({ closed: { blockId: "b", kind: "finish_early" } }));
    expect(closed).not.toContain("Undo");
    expect(closed).toContain("I have noted that you finished early");
  });
  it("marks the picked block with aria-pressed and defaults to the running block", () => {
    const html = render(props());
    expect(html).toMatch(
      /aria-pressed="true"[^>]*data-block="b"|data-block="b"[^>]*aria-pressed="true"/,
    );
    const other = render(props({ selectedId: "c" }));
    expect(other).toContain("Details · Lunch");
  });
  it("shows loading, empty, day off and error states", () => {
    expect(render(props({ day: { status: "loading" } }))).toContain(en["schedule.loading"]);
    expect(render(props({ day: { status: "error" } }))).toContain(en["schedule.error"]);
    const base = props();
    expect(
      render(
        props({ day: { status: "ready", data: { date: base.today, dayOff: false, blocks: [] } } }),
      ),
    ).toContain(en["schedule.empty"]);
    expect(
      render(
        props({ day: { status: "ready", data: { date: base.today, dayOff: true, blocks: [] } } }),
      ),
    ).toContain(en["schedule.day_off_empty"]);
  });
  it("renders in Vietnamese with the canvas weekday names", () => {
    const html = render(props({ locale: "vi" }));
    expect(html).toContain("Lịch trình");
    expect(html).toContain("Thứ Bảy, 28 tháng 11");
    expect(html).toContain("20 tháng 10 âm");
    expect(html).toContain(">T2<");
    expect(html).toContain("Xong sớm");
  });
});

const REVIEW = {
  weekId: ID,
  firstDay: "2026-11-23",
  open: true,
  tasks: {
    planned: 35,
    completed: 26,
    carried: 0,
    open: 9,
    completedTasks: [],
    perDay: [
      ["2026-11-23", 5, 5],
      ["2026-11-24", 5, 5],
      ["2026-11-25", 5, 5],
      ["2026-11-26", 5, 4],
      ["2026-11-27", 5, 5],
      ["2026-11-28", 5, 2],
      ["2026-11-29", 5, 0],
    ].map(([day, planned, completed]) => ({ day, planned, completed })),
  },
  late: { count: 1 },
  focus: { minutes: 450 },
  estimates: { measured: 0, overran: 0, estimatedMinutes: 0, actualMinutes: 0 },
  suggestions: [],
  faults: { totalPoints: 1, scaleMax: 10, cleanWeekStreak: 2, items: [] },
  spending: { spentVnd: 0, overspentExcessVnd: 0, overspent: [] },
  notes: {
    wentWell: [
      { messageKey: "schedule.review.well.wake_on_time", params: { days: 6, of: 6 } },
      {
        messageKey: "schedule.review.well.block_streak",
        params: { block: "Deep work block", days: 5, of: 6 },
      },
    ],
    watchOut: [
      {
        messageKey: "schedule.review.watch.late_start",
        params: { weekday: "thursday", block: "Deep work block" },
      },
      {
        messageKey: "schedule.review.watch.late_today",
        params: { block: "Review the weekly plan", minutes: 20 },
      },
    ],
  },
} as never;

describe("ScheduleView fault card and other tabs", () => {
  it("shows the fault points from the review on the today tab", () => {
    const html = render(props({ review: { status: "ready", data: REVIEW } }));
    expect(html).toContain("Fault points this week");
    expect(html).toContain("/ 10 points");
    expect(html).toContain("2 clean weeks in a row");
  });
  it("shows an error with retry for the fault card when the review fails", () => {
    expect(render(props({ review: { status: "error" } }))).toContain(en["schedule.review_error"]);
  });
  it("week tab: label, legend, seven columns and the link to the sheet", () => {
    const html = render(props({ tab: "week" }));
    expect(html).toContain("Week of 23 – 29 November");
    expect(html).toContain("Edit the week in the timetable sheet");
    expect(html.match(/data-week-day=/g)).toHaveLength(7);
  });
  it("week tab marks a day off", () => {
    const base = props();
    const days = base.days.status === "ready" ? base.days.data.days.slice() : [];
    days[2] = { ...days[2]!, dayOff: true, blocks: [] };
    const html = render(
      props({ tab: "week", days: { status: "ready", data: { from: "a", to: "b", days } } }),
    );
    expect(html).toContain(en["schedule.day_off"]);
  });
  it("month tab: heading, lunar labels, 42 cells and dots only on past days", () => {
    const html = render(props({ tab: "month" }));
    expect(html).toContain("November 2026 · lunar months 9 and 10");
    expect(html).toContain("1/10");
    expect(html).toContain("15 · full moon");
    expect(html.match(/data-cell=/g)).toHaveLength(42);
    expect(html).toContain('data-cell="2026-11-28" data-today="true" data-dot="none"');
    expect(html).toContain('data-cell="2026-11-27" data-today="false" data-dot="all_done"');
  });
  it("review tab: tiles, bars and the notes from the message keys", () => {
    const html = render(props({ tab: "review", review: { status: "ready", data: REVIEW } }));
    expect(html).toContain("Tasks done");
    expect(html).toContain("/ 35 tasks");
    expect(html).toContain("7 h 30");
    expect(html).toContain("5/5");
    expect(html).toContain("0/5");
    expect(html).toContain("Woke up on time all 6 days.");
    expect(html).toContain("Deep work block done 5 days out of 6.");
    expect(html).toContain("Thursday&#x27;s deep work block started late.");
    expect(html).toContain("Open the review in the timetable sheet");
  });
  it("review tab: Vietnamese sentences come from the same keys", () => {
    const html = render(
      props({ locale: "vi", tab: "review", review: { status: "ready", data: REVIEW } }),
    );
    expect(html).toContain("Dậy đúng giờ cả 6 ngày.");
    expect(html).toContain("Thứ Năm deep work block bắt đầu trễ.");
  });
  it("review tab states", () => {
    expect(render(props({ tab: "review", review: { status: "loading" } }))).toContain(
      en["schedule.loading"],
    );
    expect(render(props({ tab: "review", review: { status: "error" } }))).toContain(
      en["schedule.review_error"],
    );
    expect(render(props({ tab: "review", review: { status: "empty" } }))).toContain(
      en["schedule.review_empty"],
    );
  });
});

describe("locale files", () => {
  it("have the same schedule keys in both locales", () => {
    const keys = (c: Record<string, string>) =>
      Object.keys(c).filter((k) => k.startsWith("schedule."));
    expect(keys(vi_).sort()).toEqual(keys(en).sort());
  });
});

describe("the card stays on the block that was acted on", () => {
  /** The screen's UI state, driven by the same function as the component. */
  async function act(
    record: NonNullable<ScheduleViewProps["closed"]>,
    result: Awaited<ReturnType<typeof finishEarly>> = { ok: true },
  ) {
    const state: Pick<ScheduleViewProps, "selectedId" | "closed" | "actionError"> = {
      selectedId: null,
      closed: null,
      actionError: null,
    };
    const refresh = vi.fn(async () => {});
    await performAction(async () => result, record, {
      select: (id) => (state.selectedId = id),
      close: (done) => (state.closed = done),
      fail: (error) => (state.actionError = error),
      refresh,
    });
    return { state, refresh };
  }
  /** The day as the server returns it after the action: block `id` has the new state. */
  function dayAfter(id: string, state: DayBlock["occurrence"]["state"]) {
    const { day } = props();
    if (day.status !== "ready") throw new Error("fixture");
    const blocks = day.data.blocks.map((b) =>
      b.id === id ? { ...b, occurrence: { ...b.occurrence, state } } : b,
    );
    return { status: "ready" as const, data: { ...day.data, blocks } };
  }

  it("keeps the confirmation after Finish early on the default block", async () => {
    const { state, refresh } = await act({ blockId: "b", kind: "finish_early" });
    expect(refresh).toHaveBeenCalledTimes(1);
    const html = render(props({ ...state, day: dayAfter("b", "finished_early") }));
    expect(html).toContain("Details · Deep work block");
    expect(html).toContain("I have noted that you finished early");
  });
  it("keeps the confirmation after Ask for leave on the default block", async () => {
    const { state } = await act({ blockId: "d", kind: "leave", reason: "dentist" });
    const html = render(props({ ...state, day: dayAfter("d", "leave_granted") }));
    expect(html).toContain("Details · Study English");
    expect(html).toContain("dentist");
    expect(html).toContain("Leave requested");
  });
  it("keeps a refusal on the acted block and does not refetch", async () => {
    const { state, refresh } = await act(
      { blockId: "b", kind: "finish_early" },
      { ok: false, errorKey: "schedule.error.action", params: {} },
    );
    expect(state).toEqual({
      selectedId: "b",
      closed: null,
      actionError: { key: "schedule.error.action", params: {} },
    });
    expect(refresh).not.toHaveBeenCalled();
  });
});
