import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { ActionItemReport } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createMemoryLeaveStore } from "../src/leave";
import { createMemoryPlanStore, type PlanTask, type TaskState } from "../src/plan";
import { createTimetableRows } from "../src/timetable-rows";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "0190a0a0-0000-7000-8000-000000000001";
const TASK = "0190a0a0-0000-7000-8000-000000000002";
/** 2026-11-28 09:35 in Asia/Ho_Chi_Minh; the block below ran 08:30 to 08:50. */
const NOW = new Date("2026-11-28T02:35:00.000Z");

async function setup(
  state: TaskState,
  at = NOW,
  options: { week?: boolean; onLeave?: boolean } = {},
) {
  const planStore = createMemoryPlanStore();
  const leaveStore = createMemoryLeaveStore();
  if (options.onLeave) {
    leaveStore.add({
      id: "l",
      userId: USER,
      taskId: TASK,
      day: "2026-11-28",
      reason: "doctor",
      monitored: false,
      requestedAt: "2026-11-28T00:00:00.000Z",
    });
  }
  if (options.week !== false)
    planStore.addWeek({
      id: "w",
      userId: USER,
      firstDay: "2026-11-23",
      state: "active",
      closedAnnounced: false,
      reviewAnnounced: false,
    });
  const task: PlanTask = {
    id: TASK,
    userId: USER,
    title: "Review the plan",
    day: "2026-11-28",
    window: { start: "08:30", end: "08:50" },
    estimatedMinutes: 20,
    energyLevel: null,
    definitionOfDone: null,
    monitoringProfile: "none",
    kind: "desk",
    state,
    carriedCount: 0,
    priority: "normal",
    pendingAsk: null,
    parentRecurrenceId: null,
  };
  planStore.addTask(task);
  const timetableRows = createTimetableRows();
  timetableRows.create(
    USER,
    {
      start: "08:30",
      end: "08:50",
      name: "Review the plan",
      type: "task",
      monitored: false,
      repeatDays: ["saturday"],
    },
    { today: "2026-11-28" },
  );
  const published: { userId: string; items: ActionItemReport[] }[] = [];
  const app = await createApp(config, {
    now: () => at,
    planStore,
    leaveStore,
    timetableRows,
    publishActionItems: async (userId, items) => void published.push({ userId, items }),
  });
  return { app, published };
}

describe("late task action item", () => {
  it.each<[TaskState, number]>([
    ["planned", 1],
    ["skipped", 1],
    ["in_progress", 1],
    ["done", 0],
    ["cancelled", 0],
    ["carried", 0],
  ])("publishes a %s task past its block as %i item(s)", async (state, count) => {
    const { app, published } = await setup(state);
    await app.runActionItemJob(NOW);
    expect(published).toHaveLength(1);
    expect(published[0]?.items).toHaveLength(count);
    await app.close();
  });

  it("has its own kind, the block end as opened time and a title key", async () => {
    const { app, published } = await setup("planned");
    await app.runActionItemJob(NOW);
    expect(published[0]).toEqual({
      userId: USER,
      items: [
        {
          kind: "task_late",
          ownerService: "schedule",
          ref: TASK,
          title: { key: "schedule.action.task_missed", params: { task: "Review the plan" } },
          openedAt: "2026-11-28T01:50:00.000Z",
          dueAt: null,
          link: "/schedule",
        },
      ],
    });
    await app.close();
  });

  it("covers a user who has tasks but no week, and clears the item at the day change", async () => {
    const { app, published } = await setup("planned", NOW, { week: false });
    await app.runActionItemJob(NOW);
    expect(published.at(-1)?.items).toHaveLength(1);
    await app.runActionItemJob(new Date("2026-11-29T02:35:00.000Z"));
    expect(published).toHaveLength(2);
    expect(published.at(-1)).toEqual({ userId: USER, items: [] });
    await app.close();
  });

  it("raises nothing for a block on leave", async () => {
    const { app, published } = await setup("planned", NOW, { onLeave: true });
    await app.runActionItemJob(NOW);
    expect(published[0]?.items).toEqual([]);
    await app.close();
  });

  it("leaves the opened time to notify for a task given up before its block ends", async () => {
    const at = new Date("2026-11-28T01:40:00.000Z");
    const { app, published } = await setup("skipped", at);
    await app.runActionItemJob(at);
    expect(published[0]?.items).toHaveLength(1);
    expect(published[0]?.items[0]).not.toHaveProperty("openedAt");
    await app.close();
  });

  it("raises nothing while the block is still running", async () => {
    const at = new Date("2026-11-28T01:40:00.000Z");
    const { app, published } = await setup("planned", at);
    await app.runActionItemJob(at);
    expect(published[0]?.items).toEqual([]);
    await app.close();
  });

  it("publishes again when the user completes the task", async () => {
    const { app, published } = await setup("in_progress");
    const res = await app.inject({
      method: "POST",
      url: "/tasks/complete",
      headers: { "x-user-id": USER },
      payload: { taskId: TASK },
    });
    expect(res.statusCode).toBe(200);
    expect(published.at(-1)).toEqual({ userId: USER, items: [] });
    await app.close();
  });
});
