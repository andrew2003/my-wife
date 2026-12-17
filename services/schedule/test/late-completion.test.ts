import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { CompleteTaskResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemoryPlanStore, type TaskState } from "../src/plan";
import { createMemoryLedgerStore } from "../src/review";
import { createMemorySessionStore } from "../src/sessions";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// 2026-12-16 is a Wednesday; the user's zone is Asia/Ho_Chi_Minh (UTC+7) unless said otherwise.
const DATE = "2026-12-16";

async function setup(zone = "Asia/Ho_Chi_Minh") {
  let clock = new Date("2026-12-15T23:00:00Z"); // 06:00 local
  const published: EventEnvelope[] = [];
  const planStore = createMemoryPlanStore();
  const ledgerStore = createMemoryLedgerStore();
  const sessionStore = createMemorySessionStore();
  const app = await createApp(config, {
    planStore,
    ledgerStore,
    sessionStore,
    now: () => clock,
    publish: (e) => void published.push(e),
    readSettings: async () => ({ "calendar.time_zone": zone }),
  });
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers: H, payload });
  await post("/timetable-rows", {
    start: "09:00",
    end: "10:00",
    name: "Deep work",
    type: "task",
    monitored: true,
    repeatDays: ["wednesday"],
  });
  const created = await post("/tasks", {
    title: "Deep work",
    day: DATE,
    window: { start: "09:00", end: "10:00" },
    estimatedMinutes: 60,
    monitoringProfile: "camera",
    kind: "desk",
  });
  const taskId = created.json().data.task.id as string;
  const day = async () => {
    const res = await app.inject({ method: "GET", url: `/timetable-rows/day/${DATE}`, headers: H });
    return res.json().data.blocks as Array<{ occurrence: { state: string } }>;
  };
  return {
    post,
    day,
    taskId,
    published,
    ledgerStore,
    at: (iso: string) => void (clock = new Date(iso)),
    stored: () => planStore.getTask("u1", taskId)!,
    mark: (state: TaskState) => void (planStore.getTask("u1", taskId)!.state = state),
  };
}

const complete = (s: Awaited<ReturnType<typeof setup>>) =>
  s.post("/tasks/complete", { taskId: s.taskId });

describe("late completion on the same local day", () => {
  it.each([
    ["left unstarted past its end", "planned"],
    ["given up", "skipped"],
  ] as const)("marks an item %s done and counts it", async (_name, state) => {
    const s = await setup();
    s.mark(state);
    s.at("2026-12-16T16:59:00Z"); // 23:59 local
    expect((await s.day())[0]!.occurrence.state).toBe("missed");

    const res = await complete(s);
    expect(res.statusCode).toBe(200);
    expect(CompleteTaskResponseSchema.parse(res.json())).toMatchObject({
      data: { task: { state: "done" } },
    });
    expect(res.json().data.task).not.toHaveProperty("completedLate");
    expect((await s.day())[0]!.occurrence.state).toBe("done");
  });

  it("reads done, not finished early, when the item was started and given up", async () => {
    const s = await setup();
    s.at("2026-12-16T02:00:00Z");
    const session = await s.post("/sessions/start", { taskId: s.taskId });
    s.at("2026-12-16T02:05:00Z");
    await s.post(`/sessions/${session.json().data.session.id}/stop`, {});
    s.mark("skipped");
    s.at("2026-12-16T05:00:00Z");

    expect((await complete(s)).statusCode).toBe(200);
    expect((await s.day())[0]!.occurrence.state).toBe("done");
  });

  it("leaves the recorded fault and points unchanged and announces only the task", async () => {
    const s = await setup();
    const fault = {
      userId: "u1",
      faultId: "f1",
      type: "late_start",
      points: 2,
      occurredAt: "2026-12-16T02:05:00.000Z",
      waived: false,
    };
    s.ledgerStore.addFault({ ...fault });
    s.mark("skipped");
    s.at("2026-12-16T05:00:00Z");
    await complete(s);

    expect(s.ledgerStore.faults("u1")).toEqual([fault]);
    expect(s.published.map((e) => e.type)).toEqual(["task.started", "task.ended"]);
  });

  it("keeps a leave skipped", async () => {
    const s = await setup();
    await s.post(`/tasks/${s.taskId}/leave`, { reason: "doctor" });
    s.at("2026-12-16T05:00:00Z");
    expect((await complete(s)).statusCode).toBe(409);
    expect((await s.day())[0]!.occurrence.state).toBe("leave_granted");
  });
});

describe("item missed on a previous local day", () => {
  it.each([
    ["planned", "complete", "2026-12-16T17:00:00Z"],
    ["skipped", "complete", "2026-12-16T17:00:00Z"],
    // Starting it first must not open a way around the rule.
    ["planned", "start", "2026-12-16T17:00:00Z"],
  ] as const)("%s item: %s is rejected from local midnight", async (state, action, iso) => {
    const s = await setup();
    s.mark(state);
    s.at(iso); // 00:00 local on 2026-12-17, still 2026-12-16 in UTC
    const res = await s.post(`/tasks/${action}`, { taskId: s.taskId });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ ok: false, error: { code: "schedule.task_invalid_state" } });
    expect(s.stored().state).toBe(state);
    expect(s.published).toEqual([]);
  });

  it("is rejected when a session is started on it", async () => {
    const s = await setup();
    s.at("2026-12-16T17:00:00Z");
    expect((await s.post("/sessions/start", { taskId: s.taskId })).statusCode).toBe(409);
    expect(s.stored().state).toBe("planned");
  });

  it("does not apply to a task without a window, which is never shown as missed", async () => {
    const s = await setup();
    const created = await s.post("/tasks", {
      title: "Tidy up",
      day: DATE,
      kind: "desk",
      monitoringProfile: "none",
    });
    s.at("2026-12-17T05:00:00Z");
    const res = await s.post("/tasks/complete", { taskId: created.json().data.task.id });
    expect(res.statusCode).toBe(200);
  });

  it("uses the user's time zone, not UTC", async () => {
    const s = await setup("America/New_York");
    s.mark("skipped");
    s.at("2026-12-17T04:59:00Z"); // 23:59 on 2026-12-16 in New York
    expect((await complete(s)).statusCode).toBe(200);
  });

  it("still lets a task that is running past midnight be completed", async () => {
    const s = await setup();
    s.at("2026-12-16T02:00:00Z");
    await s.post("/tasks/start", { taskId: s.taskId });
    s.at("2026-12-16T17:05:00Z");
    expect((await complete(s)).statusCode).toBe(200);
  });
});
