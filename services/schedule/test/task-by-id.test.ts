import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { GetTaskResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

async function setup() {
  const app = await createApp(config, { now: () => new Date("2026-11-23T08:00:00.000Z") });
  const create = async (day: string) => {
    const res = await app.inject({
      method: "POST",
      url: "/tasks",
      headers: H,
      payload: { title: "Study", day, kind: "desk", monitoringProfile: "camera" },
    });
    return res.json().data.task.id as string;
  };
  const get = (id: string, headers: Record<string, string> = H) =>
    app.inject({ method: "GET", url: `/tasks/${id}`, headers });
  return { app, create, get };
}

describe("GET /tasks/:id", () => {
  it.each(["2026-11-01", "2026-11-23", "2027-01-15"])(
    "returns the owner's task of %s per TaskSchema",
    async (day) => {
      const { create, get } = await setup();
      const id = await create(day);
      const res = await get(id);
      expect(res.statusCode).toBe(200);
      const body = GetTaskResponseSchema.parse(res.json());
      expect(body).toMatchObject({ ok: true, data: { task: { id, day, title: "Study" } } });
      expect(res.json().data.task).not.toHaveProperty("userId");
      expect(res.json().data.task).not.toHaveProperty("completedLate");
    },
  );

  it.each([
    ["an unknown id", "nope", H],
    ["another user's task", undefined, { "x-user-id": "u2" }],
  ])("answers 404 for %s", async (_name, unknown, headers) => {
    const { create, get } = await setup();
    const id = await create("2026-11-23");
    const res = await get(unknown ?? id, headers);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ ok: false, error: { code: "schedule.task_not_in_plan" } });
  });

  it("answers 401 without a user", async () => {
    const { create, get } = await setup();
    expect((await get(await create("2026-11-23"), {})).statusCode).toBe(401);
  });

  it.each(["check-ins", "subtasks"])("leaves GET /tasks/%s answering", async (path) => {
    const { create, app } = await setup();
    const id = await create("2026-11-23");
    const res = await app.inject({ method: "GET", url: `/tasks/${path}?taskId=${id}`, headers: H });
    expect(res.statusCode).toBe(200);
  });
});
