import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemoryRoutineStore } from "../src/routines";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

// Local time zone defaults to UTC+7; the lunch window 11:30-13:30 local ends 06:30Z, grace 15.
async function setup(method: string) {
  const events: EventEnvelope[] = [];
  let clock = "2026-11-23T02:00:00.000Z";
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({
      "routine.lunch.level": "commit",
      "routine.commit.lunch": { method, grace_minutes: 15, fault_weight: 2 },
    }),
    now: () => new Date(clock),
    routineStore: createMemoryRoutineStore(),
    // As deployed: only a window the service saw open at `commit` is judged.
    checkinsHeldSince: new Date(0),
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const list = async () =>
    (await app.inject({ method: "GET", url: "/routines", headers: H })).json().data
      .routines as Array<{ id: string; name: string | null; commit: Record<string, unknown> }>;
  await list();
  return {
    list,
    put: (id: string, payload: object) =>
      app.inject({ method: "PUT", url: `/routines/${id}`, headers: H, payload }),
    create: (payload: object) =>
      app.inject({ method: "POST", url: "/routines", headers: H, payload }),
    tick: async (iso: string) => {
      clock = iso;
      await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    },
    lunchFaults: () =>
      events.filter(
        (e) =>
          e.type === "routine.late_detected" &&
          (e.payload as { routine: string }).routine === "meal",
      ),
  };
}

describe("web_activity is for bedtime only (spec 22 section 1)", () => {
  it.each(["breakfast", "lunch", "dinner"])("is refused for %s, changing nothing", async (id) => {
    const { put, list } = await setup("button");
    const res = await put(id, { commit: { method: "web_activity", graceMinutes: 40 } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("schedule.method_not_allowed");
    const commit = (await list()).find((r) => r.id === id)!.commit;
    expect(commit.method).toBe("button");
    expect(commit.graceMinutes).not.toBe(40);
  });

  it("is refused for a user routine", async () => {
    const { put, create } = await setup("button");
    const made = await create({ name: "Gym", time: "18:00", level: "commit" });
    const id = made.json().data.routine.id as string;
    const res = await put(id, { commit: { method: "web_activity" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("schedule.method_not_allowed");
  });

  it("is still accepted for bedtime", async () => {
    const { put } = await setup("button");
    expect((await put("sleep", { commit: { method: "web_activity" } })).statusCode).toBe(200);
  });
});

describe("a meal already stored with web_activity", () => {
  it("can still be edited and opens no fault", async () => {
    const { put, list, tick, lunchFaults } = await setup("web_activity");
    expect((await put("lunch", { commit: { graceMinutes: 20 } })).statusCode).toBe(200);
    expect((await list()).find((r) => r.id === "lunch")!.commit.method).toBe("web_activity");
    await tick("2026-11-23T05:00:00.000Z"); // inside the window
    await tick("2026-11-23T08:00:00.000Z");
    expect(lunchFaults()).toHaveLength(0);
  });
});

describe("switching a committed meal to the button method", () => {
  it.each(["web_activity", "photo_challenge"])(
    "from %s after the window opens no fault for that day, then judges the next",
    async (method) => {
      const { put, tick, lunchFaults } = await setup(method);
      await tick("2026-11-23T05:00:00.000Z"); // inside the window
      await tick("2026-11-23T08:00:00.000Z"); // past the deadline
      expect((await put("lunch", { commit: { method: "button" } })).statusCode).toBe(200);
      await tick("2026-11-23T08:01:00.000Z");
      await tick("2026-11-24T02:00:00.000Z"); // the day before is scanned again
      expect(lunchFaults()).toHaveLength(0);
      await tick("2026-11-24T05:00:00.000Z");
      await tick("2026-11-24T08:00:00.000Z");
      expect(lunchFaults()).toHaveLength(1);
    },
  );

  it("before the window ends judges that day", async () => {
    const { put, tick, lunchFaults } = await setup("web_activity");
    await tick("2026-11-23T05:00:00.000Z");
    await put("lunch", { commit: { method: "button" } });
    await tick("2026-11-23T05:01:00.000Z");
    await tick("2026-11-23T08:00:00.000Z");
    expect(lunchFaults()).toHaveLength(1);
  });
});
