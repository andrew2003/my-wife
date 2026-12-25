/** A routine below `commit` moved after its question or message was sent (#1751). */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemoryRoutineStore } from "../src/routines";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const DATE = "2026-11-23";

// Local time is UTC+7: 17:00 is 10:00Z, 19:00 is 12:00Z, and grace is 15 minutes.
const BEFORE = "2026-11-23T02:00:00.000Z";
const AT_17 = "2026-11-23T10:00:30.000Z";
const AFTER_17 = "2026-11-23T10:30:00.000Z";
const AT_19 = "2026-11-23T12:00:30.000Z";
const AFTER_19 = "2026-11-23T12:30:00.000Z";

const apps: Array<{ close: () => Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function setup() {
  const events: EventEnvelope[] = [];
  let clock = BEFORE;
  let meanwhile: (() => Promise<void>) | undefined;
  const raw: Record<string, unknown> = {
    "routine.breakfast.level": "off",
    "routine.lunch.level": "off",
    "routine.dinner.level": "off",
    "routine.wake_grace_minutes": 15,
  };
  const app = await createApp(config, {
    publish: async (e: EventEnvelope) => {
      events.push(e);
      if (e.type !== "ask.routine_checkin" && e.type !== "routine.reminder_due") return;
      const run = meanwhile;
      meanwhile = undefined;
      await run?.();
    },
    readSettings: async () => raw,
    now: () => new Date(clock),
    routineStore: createMemoryRoutineStore(),
    checkinsHeldSince: new Date(0),
    sendCheckinReply: async () => {},
  });
  apps.push(app);
  await app.inject({ method: "POST", url: "/weeks", headers: H, payload: { firstDay: DATE } });
  const create = async (level: string, time = "17:00") => {
    const res = await app.inject({
      method: "POST",
      url: "/routines",
      headers: H,
      payload: { name: "Stretch", time, level },
    });
    return res.json().data.routine.id as string;
  };
  const tick = async (iso: string) => {
    clock = iso;
    await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
  };
  const move = async (id: string, iso: string, time: string) => {
    clock = iso;
    const res = await app.inject({
      method: "PUT",
      url: `/routines/${id}`,
      headers: H,
      payload: { time },
    });
    expect(res.statusCode).toBe(200);
  };
  const checkIn = async (routineId: string, iso: string) => {
    clock = iso;
    await app.inject({
      method: "POST",
      url: "/routines/checkins",
      headers: H,
      payload: { routineId },
    });
  };
  const level = async (routineId: string, to: string) => {
    const res = await app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId, from: "off", to },
    });
    expect(res.statusCode).toBe(200);
  };
  /** Today's mark and the streak of one routine. */
  const view = async (id: string, iso: string) => {
    clock = iso;
    const res = await app.inject({ method: "GET", url: "/routines", headers: H });
    const r = res.json().data.routines.find((x: { id: string }) => x.id === id) as {
      week: Array<{ date: string; mark: string }>;
      streak: number;
    };
    return { mark: r.week.find((d) => d.date === DATE)!.mark, streak: r.streak };
  };
  /** Runs `run` while the next question or message is being sent. */
  const whileSending = (run: () => Promise<void>) => void (meanwhile = run);
  const of = (type: string) => events.filter((e) => e.type === type);
  return {
    create,
    level,
    tick,
    move,
    whileSending,
    checkIn,
    view,
    asks: () => of("ask.routine_checkin").map((e) => e.payload as { expiresAt: string }),
    messages: () => of("routine.reminder_due"),
    faults: () => of("routine.late_detected"),
  };
}

describe("a user routine at track moved later after its question", () => {
  it("is asked again at the new time, once, and raises no fault", async () => {
    const t = await setup();
    const id = await t.create("track");
    await t.tick(AT_17);
    await t.move(id, "2026-11-23T10:05:00.000Z", "19:00");
    await t.tick("2026-11-23T10:06:00.000Z");
    await t.tick("2026-11-23T11:59:00.000Z");
    expect(t.asks()).toHaveLength(1);
    await t.tick(AT_19);
    await t.tick("2026-11-23T12:05:00.000Z");
    await t.tick(AFTER_19);
    await t.tick("2026-11-24T02:00:00.000Z");
    expect(t.asks()).toHaveLength(2);
    expect(t.asks()[1]!.expiresAt).toBe("2026-11-23T12:16:00.000Z");
    expect(t.faults()).toEqual([]);
  });

  it("is judged from the new deadline, before and after the second question", async () => {
    const t = await setup();
    const id = await t.create("track");
    await t.tick(AT_17);
    expect((await t.view(id, AFTER_17)).mark).toBe("late");
    await t.move(id, AFTER_17, "19:00");
    expect((await t.view(id, "2026-11-23T11:00:00.000Z")).mark).toBe("none");
    await t.tick(AT_19);
    expect((await t.view(id, "2026-11-23T12:10:00.000Z")).mark).toBe("none");
    expect((await t.view(id, AFTER_19)).mark).toBe("late");
  });

  it.each([
    ["before the second question", "2026-11-23T11:00:00.000Z"],
    ["after it", "2026-11-23T12:10:00.000Z"],
  ])("counts a check-in %s as on time and is not asked again", async (_name, tappedAt) => {
    const t = await setup();
    const id = await t.create("track");
    await t.tick(AT_17);
    await t.move(id, AFTER_17, "19:00");
    if (tappedAt > AT_19) await t.tick(AT_19);
    const asked = t.asks().length;
    await t.checkIn(id, tappedAt);
    await t.tick("2026-11-23T12:11:00.000Z");
    expect(t.asks()).toHaveLength(asked);
    expect(await t.view(id, "2026-11-24T02:00:00.000Z")).toEqual({ mark: "kept", streak: 1 });
  });

  it("is asked once per resulting time when moved back and forth", async () => {
    const t = await setup();
    const id = await t.create("track");
    await t.tick(AT_17);
    await t.move(id, "2026-11-23T10:05:00.000Z", "19:00");
    await t.move(id, "2026-11-23T10:06:00.000Z", "17:00");
    await t.tick("2026-11-23T10:07:00.000Z");
    expect(t.asks()).toHaveLength(1);
    // Back at the time already asked about, the day is judged by that deadline again.
    expect((await t.view(id, AFTER_17)).mark).toBe("late");
    await t.move(id, AFTER_17, "19:00");
    await t.tick(AT_19);
    await t.move(id, "2026-11-23T12:01:00.000Z", "17:00");
    await t.tick("2026-11-23T12:02:00.000Z");
    await t.move(id, "2026-11-23T12:03:00.000Z", "19:00");
    await t.tick("2026-11-23T12:04:00.000Z");
    expect(t.asks()).toHaveLength(2);
  });

  it("is not asked again when already answered", async () => {
    const t = await setup();
    const id = await t.create("track");
    await t.tick(AT_17);
    await t.checkIn(id, "2026-11-23T10:05:00.000Z");
    await t.move(id, "2026-11-23T10:10:00.000Z", "19:00");
    await t.tick(AT_19);
    expect(t.asks()).toHaveLength(1);
    expect((await t.view(id, AFTER_19)).mark).toBe("kept");
  });

  it("is not asked again when moved earlier", async () => {
    const t = await setup();
    const id = await t.create("track", "19:00");
    await t.tick(AT_19);
    await t.move(id, "2026-11-23T12:01:00.000Z", "18:00");
    await t.tick("2026-11-23T12:02:00.000Z");
    expect(t.asks()).toHaveLength(1);
  });
});

describe("a user routine at remind moved later after its message", () => {
  it("is reminded again at the new time, once", async () => {
    const t = await setup();
    const id = await t.create("remind");
    await t.tick(AT_17);
    await t.move(id, "2026-11-23T10:05:00.000Z", "19:00");
    await t.tick("2026-11-23T10:06:00.000Z");
    expect(t.messages()).toHaveLength(1);
    await t.tick(AT_19);
    await t.tick("2026-11-23T12:05:00.000Z");
    expect(t.messages()).toHaveLength(2);
    expect(t.messages()[1]!.payload).toMatchObject({ dueAt: "2026-11-23T12:00:00.000Z" });
    expect(t.messages()[1]!.id).not.toBe(t.messages()[0]!.id);
    await t.move(id, "2026-11-23T12:06:00.000Z", "17:00");
    await t.move(id, "2026-11-23T12:07:00.000Z", "19:00");
    await t.tick("2026-11-23T12:08:00.000Z");
    expect(t.messages()).toHaveLength(2);
    expect(t.asks()).toEqual([]);
    expect(t.faults()).toEqual([]);
  });
});

describe("a starter meal below commit moved later after it was sent", () => {
  it.each([
    ["remind", 2, 0],
    ["track", 0, 2],
  ])("at %s is sent again for the new window", async (level, messages, questions) => {
    const t = await setup();
    await t.level("lunch", level);
    await t.move("lunch", BEFORE, "12:00");
    await t.tick("2026-11-23T05:00:30.000Z");
    await t.move("lunch", "2026-11-23T05:10:00.000Z", "15:00");
    await t.tick("2026-11-23T07:00:00.000Z");
    await t.tick("2026-11-23T08:00:30.000Z");
    await t.tick("2026-11-23T08:05:00.000Z");
    expect(t.messages()).toHaveLength(messages);
    expect(t.asks()).toHaveLength(questions);
    expect(t.faults()).toEqual([]);
  });
});

describe("a routine moved while its question or message is being sent", () => {
  const SENDING = "2026-11-23T10:00:30.000Z";

  it("at track is asked again at the new time and judged by the new deadline", async () => {
    const t = await setup();
    const id = await t.create("track");
    t.whileSending(() => t.move(id, SENDING, "19:00"));
    await t.tick(AT_17);
    expect((await t.view(id, AFTER_17)).mark).toBe("none");
    await t.tick(AT_19);
    await t.tick("2026-11-23T12:05:00.000Z");
    expect(t.asks()).toHaveLength(2);
    expect(t.asks()[1]!.expiresAt).toBe("2026-11-23T12:16:00.000Z");
    expect((await t.view(id, AFTER_19)).mark).toBe("late");
    expect(t.faults()).toEqual([]);
  });

  it("at remind is reminded again at the new time", async () => {
    const t = await setup();
    const id = await t.create("remind");
    t.whileSending(() => t.move(id, SENDING, "19:00"));
    await t.tick(AT_17);
    await t.tick(AT_19);
    await t.tick("2026-11-23T12:05:00.000Z");
    expect(t.messages()).toHaveLength(2);
    expect(t.messages()[1]!.payload).toMatchObject({ dueAt: "2026-11-23T12:00:00.000Z" });
  });

  it("keeps a second move saved while the second question is being sent", async () => {
    const t = await setup();
    const id = await t.create("track");
    await t.tick(AT_17);
    await t.move(id, "2026-11-23T10:05:00.000Z", "19:00");
    t.whileSending(() => t.move(id, "2026-11-23T12:00:30.000Z", "20:00"));
    await t.tick(AT_19);
    expect((await t.view(id, AFTER_19)).mark).toBe("none");
    await t.tick("2026-11-23T13:00:30.000Z");
    await t.tick("2026-11-23T13:05:00.000Z");
    expect(t.asks()).toHaveLength(3);
    expect(t.asks()[2]!.expiresAt).toBe("2026-11-23T13:16:00.000Z");
  });

  it.each([
    ["remind", 2, 0],
    ["track", 0, 2],
  ])("as a starter meal at %s is sent again", async (level, messages, questions) => {
    const t = await setup();
    await t.level("lunch", level);
    await t.move("lunch", BEFORE, "12:00");
    t.whileSending(() => t.move("lunch", "2026-11-23T05:00:30.000Z", "15:00"));
    await t.tick("2026-11-23T05:00:30.000Z");
    await t.tick("2026-11-23T08:00:30.000Z");
    await t.tick("2026-11-23T08:05:00.000Z");
    expect(t.messages()).toHaveLength(messages);
    expect(t.asks()).toHaveLength(questions);
    expect(t.faults()).toEqual([]);
  });

  it.each(["track", "remind"])("at %s is not sent twice when the time stays", async (level) => {
    const t = await setup();
    const id = await t.create(level);
    t.whileSending(() => t.move(id, SENDING, "17:00"));
    await t.tick(AT_17);
    await t.tick("2026-11-23T10:05:00.000Z");
    expect(t.asks().length + t.messages().length).toBe(1);
  });

  it("as a committed meal keeps the deadline it was asked with", async () => {
    const t = await setup();
    await t.level("lunch", "commit");
    await t.move("lunch", BEFORE, "12:00");
    t.whileSending(() => t.move("lunch", "2026-11-23T05:00:30.000Z", "15:00"));
    await t.tick("2026-11-23T05:00:30.000Z");
    const [asked] = t.asks();
    await t.tick("2026-11-23T08:00:30.000Z");
    expect(t.asks()).toEqual([asked]);
  });
});
