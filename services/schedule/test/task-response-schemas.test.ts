import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { CompleteTaskResponseSchema, StartTaskResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

async function setup() {
  const app = await createApp(config, { now: () => new Date("2026-11-23T08:00:00Z") });
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers: H, payload });
  const created = await post("/tasks", {
    title: "Write report",
    day: "2026-11-23",
    kind: "desk",
    estimatedMinutes: 60,
    monitoringProfile: "none",
  });
  return { post, taskId: created.json().data.task.id as string };
}

describe("task transition responses follow the contract", () => {
  it.each([
    ["/tasks/start", StartTaskResponseSchema, "in_progress"],
    ["/tasks/complete", CompleteTaskResponseSchema, "done"],
  ] as const)("%s answers the changed task", async (url, schema, state) => {
    const { post, taskId } = await setup();
    const res = await post(url, { taskId });
    const body = schema.parse(res.json());
    expect(body).toMatchObject({ ok: true, data: { task: { id: taskId, state } } });
    expect(res.json().data.task).not.toHaveProperty("userId");
  });

  it.each([
    ["/tasks/start", StartTaskResponseSchema],
    ["/tasks/complete", CompleteTaskResponseSchema],
  ] as const)("%s refusals follow the same schema", async (url, schema) => {
    const { post } = await setup();
    const res = await post(url, { taskId: "missing" });
    expect(res.statusCode).toBe(404);
    expect(schema.parse(res.json()).ok).toBe(false);
  });
});
