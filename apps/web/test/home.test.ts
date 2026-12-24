import { describe, expect, it, vi as vitest } from "vitest";
import {
  ActionItemsResponseSchema,
  DayTimetableResponseSchema,
  type ActionItem,
  type ActionItemKind,
} from "@my-wife/contracts";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import {
  areaKey,
  budgetCard,
  completeTask,
  dayProgress,
  homeFacts,
  loadActionItems,
  nextBlock,
  nextUp,
  progressAfter,
  reactionText,
  todoRows,
  wheelRows,
} from "../lib/home";
import { translate } from "../lib/i18n";
import type { Overview } from "../lib/budget-overview";
import { block, blocks, item, NOW_MS, ZONE } from "./home-fixtures";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const text = (t: { key: string; params: Record<string, string | number> }) =>
  translate("en", t.key, t.params);

describe("wheelRows", () => {
  const rows = wheelRows(blocks(), ZONE, true);

  it("keeps the fixtures valid against the day contract", () => {
    const body = { ok: true, data: { date: "2026-11-28", dayOff: false, blocks: blocks() } };
    expect(DayTimetableResponseSchema.safeParse(body).success).toBe(true);
  });

  it("shows time, title, sub-line and chip of each block in start order", () => {
    expect(rows.map((r) => [r.time, r.title, text(r.sub), text(r.chip), r.tone])).toEqual([
      ["06:30", "Wake up and take a photo", "Routine · on time", "Done", "done"],
      ["08:30", "Review the weekly plan", "20 minutes late", "Not done", "late"],
      ["09:00", "Deep work block", "09:00 – 10:30 · focus monitoring", "In progress", "now"],
      ["12:00", "Lunch", "Routine · reminder", "Upcoming", "next"],
      ["14:00", "Study English", "60 minutes", "Upcoming", "next"],
      ["23:00", "Go to bed", "I will remind you at 22:30", "Upcoming", "next"],
    ]);
  });

  it("can tick a running, upcoming or today's missed task, never a done or routine row", () => {
    expect(rows.map((r) => r.completeId !== null)).toEqual([false, true, true, false, true, false]);
    expect(rows[1]!.completeId).toBe(blocks()[1]!.occurrence.id);
    expect(rows[2]!.completeId).toBe(blocks()[2]!.occurrence.id);
  });

  it("offers no tick on a task missed on an earlier day", () => {
    const earlier = wheelRows(blocks(), ZONE, false);
    expect(earlier[1]!.completeId).toBeNull();
    expect(earlier[2]!.completeId).toBe(blocks()[2]!.occurrence.id);
  });

  it("offers no tick on a missed routine or a missed block without an occurrence", () => {
    const missedRoutine = block({
      state: "missed",
      routine: { routineId: "r", checkinKind: "button", reminderAt: null },
    });
    const noId = block({ state: "missed" });
    noId.occurrence = { ...noId.occurrence, id: null };
    expect(wheelRows([missedRoutine, noId], ZONE, true).map((r) => r.completeId)).toEqual([
      null,
      null,
    ]);
  });

  it("keeps the minutes late on a task done late, not on a routine done late", () => {
    const done = wheelRows(
      [
        block({ state: "done", minutesLate: 20 }),
        block({
          start: "10:00",
          state: "done",
          minutesLate: 20,
          routine: { routineId: "r", checkinKind: "button", reminderAt: null },
        }),
      ],
      ZONE,
      true,
    );
    expect(done.map((r) => text(r.sub))).toEqual(["20 minutes late", "Routine"]);
    expect(done[0]!.completeId).toBeNull();
  });

  it("uses the schedule chips for finished early and leave", () => {
    const other = wheelRows(
      [
        block({ name: "a", state: "finished_early" }),
        block({ name: "b", start: "10:00", state: "leave_requested" }),
        block({ name: "c", start: "11:00", state: "leave_granted" }),
      ],
      ZONE,
      true,
    );
    expect(other.map((r) => [text(r.chip), r.tone])).toEqual([
      ["Finished early", "done"],
      ["Not done", "late"],
      ["Not done", "late"],
    ]);
    // A leave turns the plan task into a skipped one, which the server refuses to complete.
    expect(other.map((r) => r.completeId)).toEqual([null, null, null]);
  });

  it("centres the first running block, else the first upcoming one", () => {
    expect(rows.findIndex((r) => r.centre)).toBe(2);
    const later = wheelRows(
      [block({ state: "done" }), block({ start: "10:00", state: "upcoming" })],
      ZONE,
      true,
    );
    expect(later.findIndex((r) => r.centre)).toBe(1);
  });
});

describe("dayProgress", () => {
  it("counts done and finished early over all blocks", () => {
    expect(dayProgress([])).toEqual({ done: 0, total: 0, percent: 0 });
    expect(dayProgress(blocks())).toEqual({ done: 1, total: 6, percent: 17 });
    expect(dayProgress([block({ state: "finished_early" }), block({ state: "missed" })])).toEqual({
      done: 1,
      total: 2,
      percent: 50,
    });
  });
});

describe("progressAfter", () => {
  const list = [
    block({ state: "done" }),
    block({ start: "10:00", state: "upcoming" }),
    block({ start: "11:00", state: "upcoming" }),
  ];
  const id = (i: number) => list[i]!.occurrence.id!;

  it("adds the saved ticks the loaded day does not show yet", () => {
    expect(progressAfter(list, new Set([id(1)]))).toMatchObject({ done: 2, total: 3 });
    expect(progressAfter(list, new Set([id(1), id(2)]))).toMatchObject({ done: 3, total: 3 });
  });

  it("counts a missed task once its tick is saved", () => {
    const missed = blocks()[1]!.occurrence.id!;
    expect(progressAfter(blocks(), new Set([missed]))).toEqual({ done: 2, total: 6, percent: 33 });
  });

  it("never counts a tick twice once the day was reloaded", () => {
    expect(progressAfter(list, new Set([id(0)]))).toMatchObject({ done: 1, total: 3 });
  });
});

describe("next up", () => {
  const camera = { hasCamera: true, supervision: "full" };

  it("is the running monitored block, counted to its end", () => {
    const view = nextUp(nextBlock(blocks()), NOW_MS, camera);
    expect(view).toMatchObject({ title: "Deep work block", count: "55:00" });
    expect(text(view!.range)).toBe("09:00 – 10:30 · with camera");
    expect(view!.href).toBe(`/schedule/focus?taskId=${blocks()[2]!.occurrence.id}`);
  });

  it("is the next upcoming monitored block when none runs", () => {
    const list = [
      block({ name: "ran", state: "done", monitored: true }),
      block({ name: "plain", start: "10:00", state: "upcoming" }),
      block({ name: "watched", start: "14:00", end: "15:00", state: "upcoming", monitored: true }),
    ];
    expect(nextBlock(list)?.name).toBe("watched");
  });

  it("is nothing when no monitored block is left", () => {
    expect(nextBlock([block({ state: "missed", monitored: true })])).toBeNull();
    expect(nextUp(null, NOW_MS, camera)).toBeNull();
  });

  it.each([
    [{ hasCamera: false, supervision: "full" }],
    [{ hasCamera: true, supervision: "timer_only" }],
  ])("does not claim a camera for %o", (ctx) => {
    expect(text(nextUp(nextBlock(blocks()), NOW_MS, ctx)!.range)).toBe("09:00 – 10:30");
  });
});

describe("budget card", () => {
  const overview = (over: Partial<Overview>) =>
    ({
      cycle: { weeks: 4 },
      weekIndex: 2,
      cycleTotalVnd: 10_000_000,
      weekLimitVnd: 2_500_000,
      weekSpentVnd: 260_000,
      cycleSpentVnd: 920_000,
      cycleRemainingVnd: 9_080_000,
      todaySpentVnd: 105_000,
      todayInVnd: 0,
      weekInVnd: 0,
      cycleInVnd: 10_000_000,
      ...over,
    }) as Overview;

  it("shows the server amounts and the week bar", () => {
    expect(budgetCard(overview({}))).toEqual({
      week: 2,
      weeks: 4,
      total: "10.000.000 ₫",
      limit: "2.500.000 ₫",
      percent: 10,
    });
  });

  it.each([
    [3_000_000, 2_500_000, 100],
    [100_000, 0, 0],
    [0, 2_500_000, 0],
  ])("spent %i of %i gives a bar of %i %%", (weekSpentVnd, weekLimitVnd, percent) => {
    expect(budgetCard(overview({ weekSpentVnd, weekLimitVnd })).percent).toBe(percent);
  });
});

describe("to handle rows", () => {
  const now = new Date(NOW_MS);
  const items: ActionItem[] = [
    item("setup_incomplete", "2026-11-26T02:00:00.000Z", "/settings", false),
    item("penalty_due", "2026-11-28T00:00:00.000Z", "/penalties", true, {
      key: "rules.action.penalty_due",
      params: { amountVnd: 50_000, dueDate: "2026-11-30" },
    }),
    item("commitment_unsigned", "2026-11-27T14:10:00.000Z", "/budget/sheet", true, {
      key: "budget.action.commitment_unsigned",
      params: { fromDate: "2026-12-14", toDate: "2027-01-10" },
    }),
    item("transaction_unassigned", "2026-11-28T01:02:00.000Z", "/anomalies", true, {
      key: "budget.action.transaction_unassigned",
      params: { amountVnd: 40_000 },
    }),
  ];

  it("keeps the fixtures valid against the contract", () => {
    expect(ActionItemsResponseSchema.safeParse({ ok: true, data: { items } }).success).toBe(true);
  });

  it("orders urgent first, then newest, with title, time, area and call to action", () => {
    const rows = todoRows(items, now, ZONE, "en");
    expect(
      rows.map((r) => [
        translate("en", r.areaKey!),
        text(r.time),
        r.title,
        translate("en", r.ctaKey),
      ]),
    ).toEqual([
      ["Budget", "Today 08:02", "A 40.000 ₫ expense has no category", "Assign category"],
      ["Budget", "Today 07:00", "A 50.000 ₫ penalty is due on 30/11", "View penalties"],
      [
        "Budget sheet",
        "Yesterday 21:10",
        "Next cycle (14/12 – 10/01) has no signed commitment",
        "Open budget sheet",
      ],
      ["Settings", "26/11", "The questions in first-time setup are still blank", "Open settings"],
    ]);
    expect(rows.map((r) => r.urgent)).toEqual([true, true, true, false]);
  });

  it.each([
    ["/budget/sheet", "home.area.budget_sheet"],
    ["/budget", "home.area.budget"],
    ["/anomalies", "home.area.budget"],
    ["/penalties", "home.area.budget"],
    ["/faults", "home.area.budget"],
    ["/debts", "home.area.budget"],
    ["/schedule/calendar", "home.area.schedule"],
    ["/settings", "home.area.settings"],
    ["/routines", "home.area.routines"],
    ["/inbox", "home.area.messages"],
    ["/budgetary", null],
  ])("names the area of %s", (link, key) => {
    expect(areaKey(link)).toBe(key);
  });

  it.each([
    ["/receipts/r1", "budget", "Budget"],
    ["/inbox", "budget", "Budget"],
    ["/budget/sheet", "budget", "Budget sheet"],
    ["/inbox", "notify", "Messages"],
  ] as const)("chips %s owned by %s as %s", (link, ownerService, chip) => {
    const owned = {
      ...item("transaction_unassigned", "2026-11-28T00:00:00.000Z", link, true),
      ownerService,
    };
    const [row] = todoRows([owned], now, ZONE, "en");
    expect([translate("en", row!.areaKey!), row!.link]).toEqual([chip, link]);
  });

  it.each<[ActionItemKind, string]>([
    ["task_late", "Open today's schedule"],
    ["calendar_not_connected", "Connect calendars"],
    ["fault_pending_reason", "Open"],
    ["template_confirmation", "Open"],
    ["balance_mismatch", "Open"],
    ["cycle_funding", "Open"],
    ["channel_unhealthy", "Open"],
    ["question_open", "Open"],
  ])("labels the action of %s", (kind, label) => {
    const [row] = todoRows([item(kind, "2026-11-28T00:00:00.000Z", "/x", true)], now, ZONE, "en");
    expect(translate("en", row!.ctaKey)).toBe(label);
  });

  it("reads the items through the gateway route", async () => {
    const f = vitest.fn(async () => json(200, { ok: true, data: { items } }));
    await expect(loadActionItems(f as never)).resolves.toMatchObject({ status: "ready" });
    expect(f).toHaveBeenCalledWith("/api/notify/action-items", { cache: "no-store" });
    const bad = async () => json(500, {});
    await expect(loadActionItems(bad as never)).resolves.toEqual({ status: "error" });
  });
});

describe("completeTask", () => {
  const task = {
    id: "11111111-1111-4111-8111-111111111111",
    title: "Study English",
    day: "2026-11-28",
    window: null,
    estimatedMinutes: 60,
    energyLevel: null,
    definitionOfDone: null,
    monitoringProfile: "none",
    kind: "desk",
    state: "done",
    carriedCount: 0,
    parentRecurrenceId: null,
  };

  it("posts the occurrence id", async () => {
    const f = vitest.fn(async () => json(200, { ok: true, data: { task } }));
    await expect(completeTask(task.id, f as never)).resolves.toEqual({ ok: true });
    expect(f).toHaveBeenCalledWith("/api/tasks/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: task.id }),
    });
  });

  it.each([
    [404, "schedule.task_not_in_plan", "home.error.task_not_in_plan"],
    [409, "schedule.task_invalid_state", "home.error.task_invalid_state"],
    [409, "schedule.task_subtasks_open", "home.error.task_subtasks_open"],
    [500, "internal", "home.error.complete"],
  ])("turns the refusal %i %s into a message", async (status, code, errorKey) => {
    const f = async () => json(status, { ok: false, error: { code, message: "x" } });
    await expect(completeTask(task.id, f as never)).resolves.toEqual({ ok: false, errorKey });
    expect(en).toHaveProperty([errorKey]);
    expect(vi).toHaveProperty([errorKey]);
  });

  it("does not report success for a body that is not the contract", async () => {
    const f = async () => json(200, { ok: true });
    await expect(completeTask(task.id, f as never)).resolves.toEqual({
      ok: false,
      errorKey: "home.error.complete",
    });
  });
});

describe("reaction", () => {
  it("praises the finished task, and the whole day when it was the last", () => {
    expect(reactionText("en", "Study English", { done: 2, total: 6, percent: 33 })).toEqual({
      text: "Well done, honey! Finished “Study English”.",
      allDone: false,
    });
    expect(reactionText("en", "Study English", { done: 6, total: 6, percent: 100 })).toEqual({
      text: "All done! A hug for my dear husband.",
      allDone: true,
    });
  });
});

describe("home locales", () => {
  it("has every home key in both locales", () => {
    const keys = Object.keys(en).filter((k) => k.startsWith("home."));
    expect(keys.length).toBeGreaterThan(30);
    for (const k of keys) expect(vi).toHaveProperty([k]);
  });

  it("uses the canvas wording for the four action titles", () => {
    expect(en["budget.action.transaction_unassigned"]).toBe(
      "A {amountVnd} expense has no category",
    );
    expect(en["rules.action.penalty_due"]).toBe("A {amountVnd} penalty is due on {dueDate}");
    expect(en["budget.action.commitment_unsigned"]).toBe(
      "Next cycle ({fromDate} – {toDate}) has no signed commitment",
    );
    expect(en["identity.action.setup_questions"]).toBe(
      "The questions in first-time setup are still blank",
    );
  });
});

describe("remark facts", () => {
  it("counts the day and names the next monitored block with its start", () => {
    expect(homeFacts(blocks())).toEqual({
      tasksDone: 1,
      tasksToday: 6,
      nextBlock: "Deep work block",
      // On the hour the start is a plain number, so a sentence may say "at 9".
      nextStart: 9,
    });
  });

  it("keeps the minutes of a start off the hour", () => {
    const list = [block({ name: "Read", start: "14:30", end: "15:00", monitored: true })];
    expect(homeFacts(list).nextStart).toBe("14:30");
  });

  it("states no block when none is left", () => {
    expect(homeFacts([block({ state: "done" })])).toEqual({ tasksDone: 1, tasksToday: 1 });
  });
});
