import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { SessionViewSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { pomodoroCount } from "../src/pomodoro";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const MIN = 60_000;

describe("pomodoroCount", () => {
  it.each([
    [100, 25, 4],
    [90, 25, 4],
    [25, 25, 1],
    [10, 25, 1],
    [120, 30, 4],
  ])("block of %i min with %i min pomodoros is %i", (block, work, count) => {
    expect(pomodoroCount(block, work)).toBe(count);
  });
});

async function setup(settings: Record<string, unknown> = {}) {
  let t = new Date("2026-11-23T08:00:00.000Z");
  const app = await createApp(config, {
    now: () => t,
    publish: (_e: EventEnvelope) => {},
    readSettings: async () => settings,
  });
  const advance = (ms: number) => (t = new Date(t.getTime() + ms));
  const create = async (estimatedMinutes: number) =>
    (
      await app.inject({
        method: "POST",
        url: "/tasks",
        headers: H,
        payload: {
          title: "Write",
          day: "2026-11-23",
          kind: "desk",
          monitoringProfile: "none",
          estimatedMinutes,
        },
      })
    ).json().data.task.id as string;
  const start = async (taskId: string) =>
    (
      await app.inject({ method: "POST", url: "/sessions/start", headers: H, payload: { taskId } })
    ).json().data.session;
  return { app, advance, create, start };
}

describe("session view pomodoro index and count", () => {
  it("counts the pomodoros of the block length with the default work length", async () => {
    const { create, start } = await setup();
    const s = await start(await create(100));
    expect(s.pomodoroIndex).toBe(1);
    expect(s.pomodoroCount).toBe(4);
    expect(SessionViewSchema.safeParse(s).success).toBe(true);
  });

  it("uses the user's work length setting", async () => {
    const { create, start } = await setup({ "schedule.pomodoro_work_minutes": 50 });
    const s = await start(await create(100));
    expect(s.pomodoroCount).toBe(2);
  });

  it("moves the index on after each completed pomodoro and keeps it in the view", async () => {
    const { app, advance, create, start } = await setup();
    const taskId = await create(100);
    const first = await start(taskId);
    advance(25 * MIN);
    await app.inject({ method: "POST", url: `/sessions/${first.id}/stop`, headers: H });
    const second = await start(taskId);
    expect(second.pomodoroIndex).toBe(2);
    expect(second.pomodoroCount).toBe(4);
    advance(10 * MIN);
    const read = await app.inject({ method: "GET", url: `/sessions/${second.id}`, headers: H });
    expect(read.json().data.session.pomodoroIndex).toBe(2);
  });

  it("never shows an index above the count", async () => {
    const { app, advance, create, start } = await setup();
    const taskId = await create(25);
    const first = await start(taskId);
    advance(25 * MIN);
    await app.inject({ method: "POST", url: `/sessions/${first.id}/stop`, headers: H });
    const second = await start(taskId);
    expect(second.pomodoroIndex).toBe(2);
    expect(second.pomodoroCount).toBe(2);
  });
});
