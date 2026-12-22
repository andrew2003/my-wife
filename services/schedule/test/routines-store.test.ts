import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  CreateRoutineResponseSchema,
  DeleteRoutineResponseSchema,
  UpdateRoutineResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp, createMemoryRoutineStore } from "../src/index";
import { overlayRoutineSettings } from "../src/routine-defs";
import { buildStarterRoutines, effectiveLevel } from "../src/routines";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const H2 = { "x-user-id": "u2" };
// 2026-11-25 is a Wednesday; the default week starts on Monday, so next week starts 2026-11-30.
const NEXT_WEEK = "2026-11-29T17:00:00.000Z";

async function setup(
  settings: Record<string, unknown> = {},
  nowIso = "2026-11-25T03:00:00.000Z",
  routineStore = createMemoryRoutineStore(),
) {
  const events: EventEnvelope[] = [];
  let clock = nowIso;
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => settings,
    now: () => new Date(clock),
    routineStore,
  });
  const list = async (headers = H, at?: string) =>
    (
      await app.inject({
        method: "GET",
        url: `/routines${at ? `?at=${at}` : ""}`,
        headers,
      })
    ).json().data.routines as Array<Record<string, any>>;
  const create = (payload: unknown, headers = H) =>
    app.inject({ method: "POST", url: "/routines", headers, payload: payload as object });
  return { app, events, list, create, setNow: (iso: string) => void (clock = iso) };
}

describe("starter routines on first read", () => {
  it("take their values from the current settings", async () => {
    const { list } = await setup({
      "routine.wake.time": "05:45",
      "routine.sleep.start": "22:30",
      "routine.bedtime_lead_minutes": 20,
      "routine.wake_grace_minutes": 10,
      "fault.weight.wake_late": 2,
    });
    const rows = await list();
    const wake = rows.find((r) => r.id === "wake")!;
    expect(wake).toMatchObject({
      kind: "wake",
      name: null,
      time: "05:45",
      leadMinutes: 0,
      level: "remind",
      commit: { method: "photo_challenge", graceMinutes: 10, faultWeight: 2 },
    });
    const sleep = rows.find((r) => r.id === "sleep")!;
    expect(sleep).toMatchObject({ time: "22:30", leadMinutes: 20 });
    expect(sleep.commit).toMatchObject({ method: "web_activity" });
    expect(rows.find((r) => r.id === "lunch")).toMatchObject({
      kind: "meal",
      time: "11:30",
      commit: { method: "button" },
    });
  });

  it("returns commit settings at every level", async () => {
    const { list } = await setup({ "routine.wake.level": "off" });
    const wake = (await list()).find((r) => r.id === "wake")!;
    expect(wake.level).toBe("off");
    expect(wake.commit.method).toBe("photo_challenge");
  });
});

describe("create", () => {
  it("stores a custom routine per user with the commit defaults", async () => {
    const { list, create } = await setup();
    const res = await create({ name: "Stretch", time: "07:15", level: "track" });
    expect(res.statusCode).toBe(200);
    const body = CreateRoutineResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.routine).toMatchObject({
      kind: "custom",
      name: "Stretch",
      time: "07:15",
      leadMinutes: 0,
      level: "track",
      pendingChange: null,
      commit: { method: "button", graceMinutes: 15, faultWeight: 1 },
    });
    expect(body.data.routine.week).toHaveLength(7);
    const mine = await list();
    expect(mine.some((r) => r.id === body.data.routine.id)).toBe(true);
    const theirs = await list(H2);
    expect(theirs.some((r) => r.id === body.data.routine.id)).toBe(false);
  });

  it("rejects an invalid body and a level of off", async () => {
    const { create } = await setup();
    expect((await create({ name: "", time: "07:15", level: "track" })).statusCode).toBe(400);
    expect((await create({ name: "A", time: "7:15", level: "track" })).statusCode).toBe(400);
    expect((await create({ name: "A", time: "07:15", level: "off" })).statusCode).toBe(400);
  });

  it("requires a user", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "POST", url: "/routines", payload: {} });
    expect(res.statusCode).toBe(401);
  });
});

describe("update", () => {
  it("changes name, time, lead and a partial commit block, kept at every level", async () => {
    const { app, create, list } = await setup();
    const id = (await create({ name: "Stretch", time: "07:15", level: "remind" })).json().data
      .routine.id as string;
    const res = await app.inject({
      method: "PUT",
      url: `/routines/${id}`,
      headers: H,
      payload: { name: "Yoga", time: "07:30", leadMinutes: 10, commit: { graceMinutes: 5 } },
    });
    expect(res.statusCode).toBe(200);
    const body = UpdateRoutineResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.routine).toMatchObject({
      name: "Yoga",
      time: "07:30",
      leadMinutes: 10,
      level: "remind",
      commit: { method: "button", graceMinutes: 5, faultWeight: 1 },
    });
    expect((await list()).find((r) => r.id === id)).toMatchObject({ name: "Yoga" });
  });

  it("feeds the stored commit settings of a starter back to the wake logic", async () => {
    const { app, list } = await setup();
    await list();
    const res = await app.inject({
      method: "PUT",
      url: "/routines/wake",
      headers: H,
      payload: { time: "05:30", commit: { method: "button", faultWeight: 3 } },
    });
    expect(res.statusCode).toBe(200);
    const wake = (await list()).find((r) => r.id === "wake")!;
    expect(wake).toMatchObject({
      time: "05:30",
      commit: { method: "button", faultWeight: 3, graceMinutes: 15 },
    });
  });

  it("returns 404 for an unknown routine and 400 for a bad body", async () => {
    const { app, create } = await setup();
    const id = (await create({ name: "S", time: "07:15", level: "track" })).json().data.routine
      .id as string;
    const put = (url: string, payload: object, headers = H) =>
      app.inject({ method: "PUT", url, headers, payload });
    expect((await put("/routines/nope", { name: "x" })).statusCode).toBe(404);
    expect((await put(`/routines/${id}`, { time: "99:00" })).statusCode).toBe(400);
    expect((await put(`/routines/${id}`, { leadMinutes: -1 })).statusCode).toBe(400);
    expect((await put(`/routines/${id}`, { name: "x" }, H2)).statusCode).toBe(404);
  });

  it.each(["wake", "sleep", "breakfast", "lunch", "dinner"])(
    "renames the starter %s and leaves its kind and rules unchanged",
    async (id) => {
      const { app, list, events } = await setup({ "routine.wake.level": "commit" });
      const before = await list();
      const res = await app.inject({
        method: "PUT",
        url: `/routines/${id}`,
        headers: H,
        payload: { name: "  Rise  " },
      });
      expect(res.statusCode).toBe(200);
      expect(UpdateRoutineResponseSchema.safeParse(res.json()).success).toBe(true);
      const old = before.find((r) => r.id === id)!;
      expect(res.json().data.routine).toEqual({ ...old, name: "Rise" });
      // Only the renamed card differs; the others keep a null name.
      expect(await list()).toEqual(before.map((r) => (r.id === id ? { ...r, name: "Rise" } : r)));
      expect((await list(H2)).find((r) => r.id === id)!.name).toBeNull();
      expect(events).toEqual([]);
    },
  );

  it("keeps the name of a starter that was never renamed at null", async () => {
    const { app, list } = await setup();
    await list();
    await app.inject({
      method: "PUT",
      url: "/routines/wake",
      headers: H,
      payload: { time: "05:30" },
    });
    expect((await list()).map((r) => r.name)).toEqual([null, null, null, null, null]);
  });

  it("rejects a blank name for a starter", async () => {
    const { app, list } = await setup();
    const res = await app.inject({
      method: "PUT",
      url: "/routines/wake",
      headers: H,
      payload: { name: "   " },
    });
    expect(res.statusCode).toBe(400);
    expect((await list()).find((r) => r.id === "wake")!.name).toBeNull();
  });
});

describe("delete", () => {
  it("removes a routine below commit at once", async () => {
    const { app, create, list } = await setup();
    const id = (await create({ name: "S", time: "07:15", level: "track" })).json().data.routine
      .id as string;
    const res = await app.inject({ method: "DELETE", url: `/routines/${id}`, headers: H });
    expect(DeleteRoutineResponseSchema.parse(res.json())).toEqual({
      ok: true,
      data: { deleted: true, pendingChange: null },
    });
    expect((await list()).some((r) => r.id === id)).toBe(false);
  });

  it("keeps a committed routine until next week, then removes it", async () => {
    const { app, create, list, events, setNow } = await setup();
    const id = (await create({ name: "S", time: "07:15", level: "commit" })).json().data.routine
      .id as string;
    const res = await app.inject({ method: "DELETE", url: `/routines/${id}`, headers: H });
    expect(res.json().data).toEqual({
      deleted: false,
      pendingChange: { to: "off", effectiveFrom: NEXT_WEEK },
    });
    const card = (await list()).find((r) => r.id === id)!;
    expect(card.level).toBe("commit");
    expect(card.pendingChange).toEqual({ to: "off", effectiveFrom: NEXT_WEEK });
    expect(events.some((e) => e.type === "routine.level_changed")).toBe(true);
    setNow(NEXT_WEEK);
    expect((await list()).some((r) => r.id === id)).toBe(false);
  });

  it("keeps the routine when the pending delete is cancelled", async () => {
    const { app, create, list } = await setup();
    const id = (await create({ name: "S", time: "07:15", level: "commit" })).json().data.routine
      .id as string;
    await app.inject({ method: "DELETE", url: `/routines/${id}`, headers: H });
    const cancel = await app.inject({
      method: "DELETE",
      url: `/routines/level-changes/${id}`,
      headers: H,
    });
    expect(cancel.statusCode).toBe(200);
    const later = await list(H, NEXT_WEEK);
    expect(later.find((r) => r.id === id)).toMatchObject({ level: "commit", pendingChange: null });
  });

  it("returns 404 for an unknown routine", async () => {
    const { app } = await setup();
    const none = await app.inject({ method: "DELETE", url: "/routines/nope", headers: H });
    expect(none.statusCode).toBe(404);
  });
});

describe("delete a starter routine", () => {
  const starter = (id: string, level: "off" | "commit") =>
    ({ id, kind: id === "wake" ? "wake" : "meal", level }) as const;

  it("hides one below commit at once and does not seed it again", async () => {
    const { app, list } = await setup();
    await list();
    const res = await app.inject({ method: "DELETE", url: "/routines/breakfast", headers: H });
    expect(res.statusCode).toBe(200);
    expect(DeleteRoutineResponseSchema.parse(res.json())).toEqual({
      ok: true,
      data: { deleted: true, pendingChange: null },
    });
    expect((await list()).map((r) => r.id)).not.toContain("breakfast");
    expect((await list(H, NEXT_WEEK)).map((r) => r.id)).not.toContain("breakfast");
    // The other user keeps the routine.
    expect((await list(H2)).map((r) => r.id)).toContain("breakfast");
  });

  it("is not seeded again when every starter is deleted", async () => {
    const { app, list } = await setup();
    for (const r of await list()) {
      await app.inject({ method: "DELETE", url: `/routines/${r.id}`, headers: H });
    }
    expect(await list()).toEqual([]);
  });

  it("answers 404 for changes to a deleted starter", async () => {
    const { app, events, list } = await setup();
    await list();
    await app.inject({ method: "DELETE", url: "/routines/breakfast", headers: H });
    const calls = [
      { method: "DELETE" as const, url: "/routines/breakfast" },
      { method: "PUT" as const, url: "/routines/breakfast", payload: { time: "07:00" } },
      {
        method: "POST" as const,
        url: "/routines/level-changes",
        payload: { routineId: "breakfast", from: "off", to: "commit" },
      },
    ];
    for (const call of calls) {
      expect((await app.inject({ ...call, headers: H })).statusCode).toBe(404);
    }
    expect(events).toEqual([]);
  });

  it("puts its level at off and keeps its other settings", () => {
    const def = {
      userId: "u1",
      id: "breakfast",
      kind: "meal" as const,
      name: null,
      time: "07:00",
      leadMinutes: 0,
      level: "track" as const,
      commit: { method: "button" as const, graceMinutes: 5, faultWeight: 2 },
      window: { from: "07:00", to: "08:30", durationMinutes: 20 },
      deleteFrom: "2026-11-25T03:00:00.000Z",
    };
    const raw = overlayRoutineSettings(
      { "routine.meals.level": "track" },
      [def],
      new Date("2026-11-25T03:00:00.000Z"),
    );
    expect(buildStarterRoutines(raw).find((r) => r.id === "breakfast")!.level).toBe("off");
    expect(buildStarterRoutines(raw).find((r) => r.id === "lunch")!.level).toBe("track");
    expect(raw["routine.meal.breakfast_window"]).toEqual(def.window);
    expect(raw["routine.commit.breakfast"]).toEqual({
      method: "button",
      grace_minutes: 5,
      fault_weight: 2,
    });
  });

  it("keeps a committed one until next week, then hides it and holds it at off", async () => {
    const store = createMemoryRoutineStore();
    const { app, list, setNow } = await setup({ "routine.wake.level": "commit" }, undefined, store);
    await list();
    const res = await app.inject({ method: "DELETE", url: "/routines/wake", headers: H });
    expect(res.json().data).toEqual({
      deleted: false,
      pendingChange: { to: "off", effectiveFrom: NEXT_WEEK },
    });
    const card = (await list()).find((r) => r.id === "wake")!;
    expect(card).toMatchObject({ level: "commit", pendingChange: { to: "off" } });
    // The level in force follows the instant asked for, whatever the settings still say.
    const level = (at: string) =>
      effectiveLevel(store, "u1", starter("wake", "commit"), new Date(at));
    expect(level("2026-11-29T16:59:59.000Z")).toBe("commit");
    expect(level(NEXT_WEEK)).toBe("off");
    setNow(NEXT_WEEK);
    expect((await list()).map((r) => r.id)).not.toContain("wake");
    expect(level(NEXT_WEEK)).toBe("off");
  });

  it("keeps a committed one when the deletion is cancelled", async () => {
    const { app, list } = await setup({ "routine.wake.level": "commit" });
    await list();
    await app.inject({ method: "DELETE", url: "/routines/wake", headers: H });
    const cancel = await app.inject({
      method: "DELETE",
      url: "/routines/level-changes/wake",
      headers: H,
    });
    expect(cancel.statusCode).toBe(200);
    expect((await list(H, NEXT_WEEK)).find((r) => r.id === "wake")).toMatchObject({
      level: "commit",
      pendingChange: null,
    });
  });

  it("drops the deletion when the user picks another level while it is pending", async () => {
    const { app, list } = await setup({ "routine.wake.level": "commit" });
    await list();
    await app.inject({ method: "DELETE", url: "/routines/wake", headers: H });
    await app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId: "wake", from: "commit", to: "track" },
    });
    expect((await list(H, NEXT_WEEK)).map((r) => r.id)).toContain("wake");
  });

  it("stays a deletion when off is chosen again while it is pending", async () => {
    const { app, list } = await setup({ "routine.wake.level": "commit" });
    await list();
    await app.inject({ method: "DELETE", url: "/routines/wake", headers: H });
    await app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId: "wake", from: "commit", to: "off" },
    });
    expect((await list(H, NEXT_WEEK)).map((r) => r.id)).not.toContain("wake");
  });
});

describe("delete a starter whose saved level changed after seeding", () => {
  /** What the web does: saves the level in the settings, then reports the change. */
  async function seeded(seedLevel: string) {
    const settings: Record<string, unknown> = { "routine.wake.level": seedLevel };
    const ctx = await setup(settings);
    await ctx.list();
    const change = async (from: string, to: string) => {
      settings["routine.wake.level"] = to;
      await ctx.app.inject({
        method: "POST",
        url: "/routines/level-changes",
        headers: H,
        payload: { routineId: "wake", from, to },
      });
    };
    const remove = async () =>
      (await ctx.app.inject({ method: "DELETE", url: "/routines/wake", headers: H })).json().data;
    const cancel = () =>
      ctx.app.inject({ method: "DELETE", url: "/routines/level-changes/wake", headers: H });
    const wake = async (at?: string) => (await ctx.list(H, at)).find((r) => r.id === "wake");
    return { ...ctx, change, remove, cancel, wake };
  }
  const pendingOff = { deleted: false, pendingChange: { to: "off", effectiveFrom: NEXT_WEEK } };

  it("waits for next week when seeded below commit and raised since", async () => {
    const { change, remove, wake } = await seeded("remind");
    await change("remind", "commit");
    expect(await remove()).toEqual(pendingOff);
    expect(await wake()).toMatchObject({ level: "commit", pendingChange: { to: "off" } });
  });

  it("goes at once when seeded at commit and the lowering has taken effect", async () => {
    const { change, remove, wake, setNow } = await seeded("commit");
    await change("commit", "track");
    setNow(NEXT_WEEK);
    expect(await remove()).toEqual({ deleted: true, pendingChange: null });
    expect(await wake()).toBeUndefined();
  });

  it("waits for next week while that lowering is still pending", async () => {
    const { change, remove, wake } = await seeded("commit");
    await change("commit", "track");
    expect(await remove()).toEqual(pendingOff);
    expect(await wake()).toMatchObject({ level: "commit", pendingChange: { to: "off" } });
  });

  it("stays at commit when the deletion of a pending lowering is cancelled", async () => {
    const { change, remove, cancel, wake } = await seeded("commit");
    await change("commit", "track");
    await remove();
    expect((await cancel()).statusCode).toBe(200);
    expect(await wake()).toMatchObject({ level: "commit", pendingChange: null });
  });

  it("stays at commit after a cancelled lowering, then a cancelled deletion", async () => {
    const { change, remove, cancel, wake } = await seeded("commit");
    await change("commit", "track");
    await cancel();
    expect(await remove()).toEqual(pendingOff);
    await cancel();
    expect(await wake()).toMatchObject({ level: "commit", pendingChange: null });
    expect(await wake(NEXT_WEEK)).toMatchObject({ level: "commit" });
    // And once more: nothing is lost by repeating it.
    expect(await remove()).toEqual(pendingOff);
    await cancel();
    expect(await wake()).toMatchObject({ level: "commit" });
  });

  it("follows a level saved after the cancellations", async () => {
    const { change, remove, cancel, wake } = await seeded("commit");
    await change("commit", "track");
    await cancel();
    await remove();
    await cancel();
    await change("commit", "commit");
    expect(await wake()).toMatchObject({ level: "commit", pendingChange: null });
    await change("commit", "remind");
    expect(await wake(NEXT_WEEK)).toMatchObject({ level: "remind" });
  });
});

describe("order of the list", () => {
  it("is wake up, go to bed, the meals, then own routines as created", async () => {
    const { list, create } = await setup();
    await create({ name: "Exercise", time: "05:00", level: "track" });
    await create({ name: "Reading", time: "04:00", level: "track" });
    const rows = await list();
    expect(rows.map((r) => r.name ?? r.id)).toEqual([
      "wake",
      "sleep",
      "breakfast",
      "lunch",
      "dinner",
      "Exercise",
      "Reading",
    ]);
  });
});

describe("level of a custom routine", () => {
  it("follows the level-changes route and the lowering rule", async () => {
    const { app, create, list } = await setup();
    const id = (await create({ name: "S", time: "07:15", level: "remind" })).json().data.routine
      .id as string;
    await app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId: id, from: "remind", to: "commit" },
    });
    expect((await list()).find((r) => r.id === id)!.level).toBe("commit");
    await app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId: id, from: "commit", to: "track" },
    });
    const card = (await list()).find((r) => r.id === id)!;
    expect(card.level).toBe("commit");
    expect(card.pendingChange.to).toBe("track");
    expect((await list(H, NEXT_WEEK)).find((r) => r.id === id)!.level).toBe("track");
  });
});
