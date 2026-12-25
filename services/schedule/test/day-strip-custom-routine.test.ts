/** The day strip reads a routine block of a routine the user added as that routine (#1571). */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { DaysResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// Monday 2026-11-23, local time is UTC+7.
const DATE = "2026-11-23";
const at = (local: string) => new Date(`${DATE}T${local}:00+07:00`);

const apps: Array<{ close: () => Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function setup(settings: Record<string, unknown> = {}) {
  let now = at("05:00");
  const app = await createApp(config, {
    now: () => now,
    publish: () => {},
    readSettings: async () => ({
      "routine.breakfast.level": "off",
      "routine.lunch.level": "off",
      "routine.dinner.level": "off",
      "routine.wake_grace_minutes": 15,
      ...settings,
    }),
  });
  apps.push(app);
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers: H, payload });
  await post("/weeks", { firstDay: DATE });
  return {
    setNow: (local: string) => (now = at(local)),
    routine: async (name: string, time: string, level = "commit") => {
      const res = await post("/routines", { name, time, level });
      return res.json().data.routine.id as string;
    },
    row: async (name: string, start: string, end: string) => {
      const res = await post("/timetable-rows", {
        start,
        end,
        name,
        type: "routine_block",
        monitored: false,
        repeatDays: ["monday"],
      });
      expect(res.statusCode).toBe(201);
    },
    checkIn: async (routineId: string) => {
      const res = await post("/routines/checkins", { routineId });
      expect(res.statusCode).toBe(200);
    },
    day: async () => {
      const res = await app.inject({
        method: "GET",
        url: `/timetable-rows/days?from=${DATE}&to=${DATE}`,
        headers: H,
      });
      expect(DaysResponseSchema.safeParse(res.json()).success).toBe(true);
      const day = res.json().data.days[0];
      return {
        outcome: day.outcome as string,
        blocks: day.blocks.map((b: { occurrence: unknown }) => b.occurrence),
      };
    },
  };
}

describe("day strip: block of a routine the user added", () => {
  it.each([
    ["committed, block starting at the routine time", "commit", "Stretch", "17:00", "17:30"],
    ["tracked, block starting at the routine time", "track", "Stretch", "17:00", "17:30"],
    ["another name, block starting at the routine time", "commit", "Evening", "17:00", "17:30"],
    ["routine time inside the block", "commit", "Evening", "16:45", "17:30"],
  ])(
    "does not mark the day late for a check-in in time: %s",
    async (_n, level, name, start, end) => {
      const t = await setup();
      const id = await t.routine("Stretch", "17:00", level);
      await t.row(name, start, end);
      t.setNow("17:05");
      await t.checkIn(id);
      t.setNow("19:00");
      const d = await t.day();
      expect(d.blocks[0]).toMatchObject({
        id: `${id}:${DATE}`,
        state: "done",
        routine: { routineId: id, checkinKind: "button" },
      });
      expect(d.outcome).toBe("all_done");
    },
  );

  it("marks the day late when a committed routine was not checked in", async () => {
    const t = await setup();
    await t.routine("Stretch", "17:00");
    await t.row("Stretch", "17:00", "17:30");
    t.setNow("19:00");
    const d = await t.day();
    expect(d.blocks[0]).toMatchObject({ state: "missed" });
    expect(d.outcome).toBe("something_late");
  });

  it("judges by the routine time and grace, not the end of the block", async () => {
    const t = await setup();
    const id = await t.routine("Stretch", "17:00");
    await t.row("Stretch", "17:00", "18:00");
    t.setNow("17:30");
    await t.checkIn(id);
    expect((await t.day()).outcome).toBe("something_late");
  });

  it("only reminds at the remind level", async () => {
    const t = await setup();
    const id = await t.routine("Stretch", "17:00", "remind");
    await t.row("Stretch", "17:00", "17:30");
    t.setNow("19:00");
    const d = await t.day();
    expect(d.blocks[0]).toMatchObject({
      state: "done",
      routine: { routineId: id, checkinKind: "reminder_only" },
    });
    expect(d.outcome).toBe("all_done");
  });

  it("wins over a meal window the block overlaps when it names the routine", async () => {
    const t = await setup({ "routine.breakfast.level": "track" });
    const id = await t.routine("Vitamins", "07:00");
    await t.row("Vitamins", "07:00", "07:15");
    t.setNow("07:05");
    await t.checkIn(id);
    expect((await t.day()).blocks[0]).toMatchObject({ routine: { routineId: id } });
  });

  it("leaves a meal block to the meal when a routine only falls inside it", async () => {
    const t = await setup({ "routine.breakfast.level": "track" });
    await t.routine("Vitamins", "07:15");
    await t.row("Breakfast", "06:30", "08:00");
    expect((await t.day()).blocks[0]).toMatchObject({ routine: { routineId: "breakfast" } });
  });

  it.each([
    ["overlapping meal", "lunch", "12:00", "11:30", "12:30"],
    ["meal window starting with the block", "lunch", "11:45", "11:30", "12:30"],
    ["wake-up starting with the block", "wake", "06:15", "06:00", "06:30"],
    ["bedtime starting with the block", "sleep", "23:15", "23:00", "23:30"],
  ])("ignores a starter routine at off: %s", async (_n, starter, time, start, end) => {
    const t = await setup({
      [`routine.${starter}.level`]: "off",
      "routine.meal.lunch_window": { from: "11:30", to: "13:00", durationMinutes: 30 },
      "routine.wake.time": "06:00",
      "routine.sleep.start": "23:00",
    });
    const id = await t.routine("Walk", time);
    await t.row("Health", start, end);
    t.setNow(time);
    await t.checkIn(id);
    t.setNow("23:45");
    const d = await t.day();
    expect(d.blocks[0]).toMatchObject({ state: "done", routine: { routineId: id } });
    expect(d.outcome).toBe("all_done");
  });
});
