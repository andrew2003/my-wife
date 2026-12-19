import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  CreateRoutineResponseSchema,
  DeleteRoutineResponseSchema,
  UpdateRoutineResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const H2 = { "x-user-id": "u2" };
// 2026-11-25 is a Wednesday; the default week starts on Monday, so next week starts 2026-11-30.
const NEXT_WEEK = "2026-11-29T17:00:00.000Z";

async function setup(settings: Record<string, unknown> = {}, nowIso = "2026-11-25T03:00:00.000Z") {
  const events: EventEnvelope[] = [];
  let clock = nowIso;
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => settings,
    now: () => new Date(clock),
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

  it("does not name a starter routine", async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: "PUT",
      url: "/routines/wake",
      headers: H,
      payload: { name: "Rise" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("schedule.starter_routine_unnamed");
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

  it("refuses to delete a starter routine and an unknown one", async () => {
    const { app } = await setup();
    const starter = await app.inject({ method: "DELETE", url: "/routines/wake", headers: H });
    expect(starter.statusCode).toBe(409);
    expect(starter.json().error.code).toBe("schedule.starter_routine");
    const none = await app.inject({ method: "DELETE", url: "/routines/nope", headers: H });
    expect(none.statusCode).toBe(404);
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
