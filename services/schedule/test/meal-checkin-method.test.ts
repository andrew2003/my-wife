import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemoryRoutineDefStore, holdLoosening, type RoutineDef } from "../src/routine-defs";
import { createMemoryRoutineStore } from "../src/routines";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

// Local time zone defaults to UTC+7; the lunch window 11:30-13:30 local ends 06:30Z, grace 15.
async function setup(method: string, level = "commit") {
  const events: EventEnvelope[] = [];
  let clock = "2026-11-23T02:00:00.000Z";
  const routineDefStore = createMemoryRoutineDefStore();
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({
      "routine.lunch.level": level,
      "routine.commit.lunch": { method, grace_minutes: 15, fault_weight: 2 },
    }),
    now: () => new Date(clock),
    routineStore: createMemoryRoutineStore(),
    routineDefStore,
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
    // A lunch switched to the photo method before the service refused that (MW-749).
    storedSwitchToPhoto: () => {
      const def: RoutineDef = routineDefStore.get("u1", "lunch")!;
      const next: RoutineDef = { ...def, commit: { ...def.commit, method: "photo_challenge" } };
      const at = new Date(clock);
      // The week of these cases ends at local midnight before Monday 2026-11-30.
      const weekEnd = new Date("2026-11-29T17:00:00.000Z");
      routineDefStore.put(level === "commit" ? holdLoosening(def, next, at, weekEnd, {}) : next);
    },
    asks: () => events.filter((e) => e.type === "ask.routine_checkin"),
    post: (url: string, payload: object) =>
      app.inject({ method: "POST", url, headers: H, payload }),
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

// Spec 22 section 1 and spec 00: a loosening applies from the next week (from 2026-11-30 local).
describe("switching a committed meal away from the button method (#1722)", () => {
  it.each([
    ["before today's window", "2026-11-23T02:00:00.000Z"],
    ["during today's window", "2026-11-23T05:00:00.000Z"],
    ["after the window, inside the grace", "2026-11-23T06:35:00.000Z"],
  ])("%s keeps today's check-in and its fault", async (_name, at) => {
    const { storedSwitchToPhoto, tick, lunchFaults, list } = await setup("button");
    if (at > "2026-11-23T04:30") await tick("2026-11-23T04:31:00.000Z");
    await tick(at);
    storedSwitchToPhoto();
    expect((await list()).find((r) => r.id === "lunch")!.commit.method).toBe("photo_challenge");
    if (at < "2026-11-23T06:30") await tick("2026-11-23T05:30:00.000Z");
    await tick("2026-11-23T08:00:00.000Z");
    expect(lunchFaults()).toHaveLength(1);
  });

  it("still asks with the button, and a check-in satisfies it", async () => {
    const { storedSwitchToPhoto, tick, post, asks, lunchFaults } = await setup("button");
    storedSwitchToPhoto();
    await tick("2026-11-23T05:00:00.000Z");
    expect(asks()).toHaveLength(1);
    expect((await post("/routines/checkins", { routineId: "lunch" })).statusCode).toBe(200);
    await tick("2026-11-23T08:00:00.000Z");
    expect(lunchFaults()).toHaveLength(0);
  });

  it("applies from the next week, not from the next day", async () => {
    const { storedSwitchToPhoto, tick, asks, lunchFaults } = await setup("button");
    storedSwitchToPhoto();
    await tick("2026-11-29T05:00:00.000Z"); // Sunday, the last day of the week
    await tick("2026-11-29T08:00:00.000Z");
    expect(lunchFaults()).toHaveLength(1);
    await tick("2026-11-30T05:00:00.000Z");
    await tick("2026-11-30T08:00:00.000Z");
    expect(asks()).toHaveLength(1);
    expect(lunchFaults()).toHaveLength(1);
  });

  it("switching back to the button stays judged in the next week", async () => {
    const { storedSwitchToPhoto, put, tick, lunchFaults } = await setup("button");
    storedSwitchToPhoto();
    await put("lunch", { commit: { method: "button" } });
    await tick("2026-11-30T05:00:00.000Z");
    await tick("2026-11-30T08:00:00.000Z");
    expect(lunchFaults()).toHaveLength(1);
  });

  it("cannot be raised to commit with the stored method below commit", async () => {
    const { storedSwitchToPhoto, post, tick, asks, lunchFaults, list } = await setup(
      "button",
      "track",
    );
    storedSwitchToPhoto();
    const raise = { routineId: "lunch", from: "track", to: "commit" };
    const res = await post("/routines/level-changes", raise);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("schedule.method_not_allowed");
    expect((await list()).find((r) => r.id === "lunch")).toMatchObject({
      level: "track",
      commit: { method: "photo_challenge" },
    });
    await tick("2026-11-23T05:00:00.000Z");
    await tick("2026-11-23T08:00:00.000Z");
    // At `track` the meal is still asked, by the button, and never judged.
    expect(asks()).toHaveLength(1);
    expect(lunchFaults()).toHaveLength(0);
  });
});

// Decision "Check-in methods that cannot be judged" (MW-749).
describe("a method that cannot be judged", () => {
  const notAllowed = async (res: { statusCode: number; json: () => any }) => {
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("schedule.method_not_allowed");
  };
  const raise = (routineId: string) => ({ routineId, from: "track", to: "commit" });

  // [routine, stored method it starts with, method refused]
  it.each([
    ["lunch", "button", "photo_challenge"],
    ["lunch", "button", "web_activity"],
    ["sleep", "web_activity", "button"],
    ["sleep", "web_activity", "photo_challenge"],
  ])("is refused as a change: %s from %s to %s", async (id, stored, method) => {
    const { put, list } = await setup("button");
    await notAllowed(await put(id, { commit: { method, graceMinutes: 40 } }));
    const commit = (await list()).find((r) => r.id === id)!.commit;
    expect(commit.method).toBe(stored);
    expect(commit.graceMinutes).not.toBe(40);
  });

  it.each(["button", "photo_challenge"])("is not %s for wake-up", async (method) => {
    const { put } = await setup("button", "track");
    expect((await put("wake", { commit: { method } })).statusCode).toBe(200);
  });

  it("is kept when an edit leaves it unchanged, and a judged one can then be chosen", async () => {
    const { storedSwitchToPhoto, put, post, list } = await setup("button", "track");
    storedSwitchToPhoto();
    const same = { method: "photo_challenge", graceMinutes: 20 };
    expect((await put("lunch", { name: "Noon", commit: same })).statusCode).toBe(200);
    expect((await list()).find((r) => r.id === "lunch")!.commit).toMatchObject(same);
    expect((await put("lunch", { commit: { method: "button" } })).statusCode).toBe(200);
    expect((await post("/routines/level-changes", raise("lunch"))).statusCode).toBe(200);
  });

  it("does not stop other level changes, nor a stored commit from staying", async () => {
    const { storedSwitchToPhoto, post } = await setup("button", "track");
    storedSwitchToPhoto();
    const lower = { routineId: "lunch", from: "track", to: "remind" };
    expect((await post("/routines/level-changes", lower)).statusCode).toBe(200);
    await notAllowed(await post("/routines/level-changes", raise("lunch")));
  });

  it("does not refuse repeating commit on a routine already committed", async () => {
    const { post } = await setup("photo_challenge");
    const again = { routineId: "lunch", from: "commit", to: "commit" };
    expect((await post("/routines/level-changes", again)).statusCode).toBe(200);
  });

  it("is never what a user routine created at commit has", async () => {
    const { create, list } = await setup("button");
    const made = await create({ name: "Gym", time: "18:00", level: "commit" });
    const id = made.json().data.routine.id as string;
    expect((await list()).find((r) => r.id === id)!.commit.method).toBe("button");
  });
});
