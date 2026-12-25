import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { StopSessionResponseSchema } from "@my-wife/contracts";
import { createApp, type ScheduleDeps } from "../src/index";

/** A stop with no reason on an open task is not "finished early" (#1813). */
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const DATE = "2026-12-16";
const at = (time: string) => new Date(`${DATE}T${time}:00.000Z`);

async function setup(deps: ScheduleDeps = {}) {
  let clock = at("02:00");
  const app = await createApp(config, {
    ...deps,
    now: () => clock,
    readSettings: async () => ({ "calendar.time_zone": "Asia/Ho_Chi_Minh" }),
  });
  const post = (url: string, payload?: Record<string, unknown>) =>
    app.inject({ method: "POST", url, headers: H, ...(payload ? { payload } : {}) });
  const get = async (url: string) =>
    (await app.inject({ method: "GET", url, headers: H })).json().data;
  await post("/timetable-rows", {
    start: "09:00",
    end: "10:00",
    name: "Deep work",
    type: "task",
    monitored: true,
    repeatDays: ["wednesday"],
  });
  const taskId = (
    await post("/tasks", {
      title: "Deep work",
      day: DATE,
      window: { start: "09:00", end: "10:00" },
      estimatedMinutes: 60,
      monitoringProfile: "camera",
      kind: "desk",
    })
  ).json().data.task.id as string;
  const sessionId = (await post("/sessions/start", { taskId })).json().data.session.id as string;
  clock = at("02:10");
  return {
    taskId,
    sessionId,
    post,
    stop: (payload?: Record<string, unknown>) => post(`/sessions/${sessionId}/stop`, payload),
    session: async () => (await get(`/sessions/${sessionId}`)).session,
    task: async () => (await get(`/tasks/${taskId}`)).task,
    block: async () => (await get(`/timetable-rows/day/${DATE}`)).blocks[0].occurrence,
  };
}

describe("POST /sessions/:id/stop with no reason", () => {
  it.each([
    ["no body", undefined],
    ["an empty body", {}],
  ])("marks the end as not finished early, with %s", async (_name, payload) => {
    const s = await setup();
    const res = await s.stop(payload);
    expect(StopSessionResponseSchema.safeParse(res.json()).success).toBe(true);
    expect(res.json().data.session).toMatchObject({
      endedAt: at("02:10").toISOString(),
      stopReason: null,
      endedByCarryOver: true,
    });
    expect((await s.task()).state).toBe("in_progress");
    expect((await s.block()).state).toBe("in_progress");
  });

  it("keeps the block finished early when the user finishes the task afterwards", async () => {
    const s = await setup();
    await s.stop();
    await s.post(`/tasks/${s.taskId}/finish-early`);
    expect((await s.block()).state).toBe("finished_early");
  });

  it("does not mark a stop with a reason", async () => {
    const s = await setup();
    await s.stop({ reason: "interruption" });
    expect(await s.session()).not.toHaveProperty("endedByCarryOver");
  });

  it("does not mark the session that finishing early ends", async () => {
    const s = await setup();
    await s.post(`/tasks/${s.taskId}/finish-early`);
    expect(await s.session()).not.toHaveProperty("endedByCarryOver");
    expect((await s.block()).state).toBe("finished_early");
  });

  it("does not mark a later stop of a session that finishing early ended", async () => {
    const s = await setup();
    await s.post(`/tasks/${s.taskId}/finish-early`);
    await s.stop();
    expect(await s.session()).not.toHaveProperty("endedByCarryOver");
  });
});
