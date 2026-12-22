import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// 2026-11-24 is a Tuesday; lunch window 11:30-13:30 local = 04:30Z-06:30Z.
const NOW = "2026-11-24T03:00:00.000Z";

async function setup(settings: Record<string, unknown>) {
  const events: EventEnvelope[] = [];
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => settings,
    now: () => new Date(NOW),
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const levels = async (at?: string) => {
    const res = await app.inject({
      method: "GET",
      url: `/routines${at ? `?at=${at}` : ""}`,
      headers: H,
    });
    return Object.fromEntries(
      res.json().data.routines.map((r: { id: string; level: string }) => [r.id, r.level]),
    );
  };
  const change = (routineId: string, from: string, to: string) =>
    app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId, from, to },
    });
  return { app, events, levels, change };
}

describe("one level per routine", () => {
  it("changes lunch alone and needs no settings write", async () => {
    const settings = { "routine.meals.level": "remind" };
    const { levels, change } = await setup(settings);
    expect((await levels()).lunch).toBe("remind");
    expect((await change("lunch", "remind", "track")).statusCode).toBe(200);
    const after = await levels();
    expect(after.lunch).toBe("track");
    expect(after.dinner).toBe("remind");
    expect(settings).toEqual({ "routine.meals.level": "remind" });
  });

  it("takes the first level of a starter from the settings, then the store", async () => {
    const settings: Record<string, unknown> = { "routine.wake.level": "remind" };
    const { levels } = await setup(settings);
    expect((await levels()).wake).toBe("remind");
    settings["routine.wake.level"] = "commit";
    expect((await levels()).wake).toBe("remind");
  });

  it("makes the reminder job use the level from the route", async () => {
    const { app, events, levels, change } = await setup({ "routine.meals.level": "off" });
    await levels();
    await change("lunch", "off", "remind");
    await app.runRoutineJob(new Date("2026-11-24T04:30:00.000Z"));
    const ids = events.filter((e) => e.type === "routine.reminder_due").map((e) => String(e.id));
    expect(ids.some((i) => i.includes("-lunch-"))).toBe(true);
    expect(ids.some((i) => i.includes("-dinner-"))).toBe(false);
  });

  it("keeps a lowering from commit pending until next week and lets it be cancelled", async () => {
    const { app, levels, change } = await setup({ "routine.wake.level": "commit" });
    await levels();
    await change("wake", "commit", "remind");
    expect((await levels()).wake).toBe("commit");
    expect((await levels("2026-11-29T17:00:00.000Z")).wake).toBe("remind");
    const res = await app.inject({
      method: "DELETE",
      url: "/routines/level-changes/wake",
      headers: H,
    });
    expect(res.statusCode).toBe(200);
    expect((await levels("2026-11-29T17:00:00.000Z")).wake).toBe("commit");
  });

  it("uses the level for an own routine and a later raise", async () => {
    const { app, levels, change } = await setup({});
    const created = await app.inject({
      method: "POST",
      url: "/routines",
      headers: H,
      payload: { name: "Read", time: "20:00", level: "remind" },
    });
    const id = created.json().data.routine.id;
    await change(id, "remind", "track");
    expect((await levels())[id]).toBe("track");
  });
});

// The client's `from` may come from a stale page; the stored level decides (#1373).
describe("a level change with a stale from", () => {
  // Monday 2026-11-30 00:00 at UTC+7.
  const NEXT_WEEK = "2026-11-29T17:00:00.000Z";
  const committed = { "routine.wake.level": "commit" };
  const changedEvents = (events: EventEnvelope[]) =>
    events.filter((e) => e.type === "routine.level_changed");

  it.each([
    ["track", "off"],
    ["off", "remind"],
    ["remind", "track"],
  ])("keeps commit until next week for from: %s, to: %s", async (from, to) => {
    const { events, levels, change } = await setup(committed);
    const res = await change("wake", from, to);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.change).toMatchObject({
      from: "commit",
      to,
      effectiveFrom: NEXT_WEEK,
    });
    expect(changedEvents(events)[0]!.payload).toMatchObject({ from: "commit", to });
    expect((await levels()).wake).toBe("commit");
    expect((await levels(NEXT_WEEK)).wake).toBe(to);
  });

  it("protects a routine that another page raised to commit", async () => {
    const { levels, change } = await setup({ "routine.wake.level": "track" });
    await change("wake", "track", "commit");
    await change("wake", "track", "off");
    expect((await levels()).wake).toBe("commit");
    expect((await levels(NEXT_WEEK)).wake).toBe("off");
  });

  it.each([["commit"], ["off"]])(
    "applies a lowering from track at once even when from says %s",
    async (from) => {
      const { levels, change } = await setup({ "routine.wake.level": "track" });
      const res = await change("wake", from, "off");
      expect(res.json().data.change).toMatchObject({ from: "track", effectiveFrom: NOW });
      expect((await levels()).wake).toBe("off");
    },
  );

  it("keeps commit while a lowering is pending", async () => {
    const { levels, change } = await setup(committed);
    await change("wake", "commit", "track");
    await change("wake", "track", "off");
    expect((await levels()).wake).toBe("commit");
    expect((await levels(NEXT_WEEK)).wake).toBe("off");
  });

  it("keeps commit after a cancelled lowering", async () => {
    const { app, levels, change } = await setup(committed);
    await change("wake", "commit", "track");
    await app.inject({ method: "DELETE", url: "/routines/level-changes/wake", headers: H });
    const res = await change("wake", "track", "off");
    expect(res.json().data.change).toMatchObject({ from: "commit", effectiveFrom: NEXT_WEEK });
    expect((await levels()).wake).toBe("commit");
  });

  it("refuses a routine that does not exist", async () => {
    const { events, change } = await setup(committed);
    const res = await change("custom_missing", "commit", "off");
    expect(res.statusCode).toBe(404);
    expect(changedEvents(events)).toEqual([]);
  });
});
