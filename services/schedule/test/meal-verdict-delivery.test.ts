/** A check-in tapped in time raises no fault, however late it is processed (#1727). */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp, type ScheduleDeps } from "../src/app";
import { createMemoryRoutineStore } from "../src/routines";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

// Local time is UTC+7: lunch ends 06:30Z and, with grace 15, a tap is late from 06:46Z.
const day = (time: string) => `2026-11-23T${time}Z`;

const apps: Array<{ close: () => Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function setup(deps: Partial<ScheduleDeps> = {}) {
  const events: EventEnvelope[] = [];
  let clock = day("02:00:00");
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({
      "routine.breakfast.level": "off",
      "routine.lunch.level": "commit",
      "routine.dinner.level": "off",
      "routine.commit.lunch": { method: "button", grace_minutes: 15, fault_weight: 2 },
    }),
    now: () => new Date(clock),
    routineStore: createMemoryRoutineStore(),
    checkinsHeldSince: new Date(0),
    ...deps,
  });
  apps.push(app);
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  await app.inject({ method: "GET", url: "/routines", headers: H });
  const tick = async (time: string) => {
    clock = day(time);
    const res = await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    return (res.json() as { data: { failed: string[] } }).data;
  };
  await tick("04:31:00");
  const asked = events.find((e) => e.type === "ask.routine_checkin")!;
  const press = async (tappedAt: string, processedAt = tappedAt) => {
    clock = day(processedAt);
    await app.onReplyReceived({
      id: "reply-1",
      type: "notify.reply_received",
      occurredAt: day(processedAt),
      userId: "u1",
      schemaVersion: 1,
      payload: {
        questionId: (asked.payload as { questionId: string }).questionId,
        sourceService: "schedule",
        kind: "routine_checkin",
        value: "done",
        answeredAt: day(tappedAt),
        via: "chat",
      },
    } as EventEnvelope);
  };
  const faults = () => events.filter((e) => e.type === "routine.late_detected");
  /** A reply to a question of another service, as the same subject carries it. */
  const foreignReply = () =>
    app.onReplyReceived({
      id: "reply-2",
      type: "notify.reply_received",
      occurredAt: day("06:00:00"),
      userId: "u1",
      schemaVersion: 1,
      payload: {
        questionId: "q-budget",
        sourceService: "budget",
        kind: "budget_category",
        value: "food",
        answeredAt: day("06:00:00"),
        via: "chat",
      },
    } as EventEnvelope);
  return { tick, press, faults, foreignReply };
}

describe("the verdict of a committed meal", () => {
  // [case, tap, processed, job ticks before processing, faults]
  it.each([
    ["last second, one tick before it is processed", "06:45:59", "06:46:30", ["06:46:00"], 0],
    ["at the deadline, processed within the allowance", "06:45:00", "06:46:59", ["06:46:59"], 0],
    ["just after the grace", "06:46:00", "06:46:01", [], 1],
    ["long after the deadline", "07:30:00", "07:30:00", [], 1],
  ])("tap %s", async (_name, tapped, processed, ticks, faults) => {
    const t = await setup();
    for (const at of ticks) await t.tick(at);
    await t.press(tapped, processed);
    await t.tick("08:00:00");
    expect(t.faults()).toHaveLength(faults);
  });

  // [job tick, faults when nobody taps]
  it.each([
    ["06:45:00", 0],
    ["06:46:00", 0],
    ["06:46:59", 0],
    ["06:47:00", 1],
    ["09:00:00", 1],
  ])("with no tap, the job at %s raises %s fault(s)", async (at, faults) => {
    const t = await setup();
    await t.tick(at);
    expect(t.faults()).toHaveLength(faults);
    // The minutes late are those of the deadline, not of the tick that noticed.
    for (const f of t.faults()) expect(f.payload).toMatchObject({ minutesLate: 16 });
  });

  it.each([
    ["replies are still waiting", async () => false],
    ["the bus cannot answer", async () => Promise.reject(new Error("disconnected"))],
  ])("waits while %s", async (_name, repliesDrained) => {
    const t = await setup({ repliesDrained });
    expect((await t.tick("08:00:00")).failed).toEqual([]);
    expect(t.faults()).toEqual([]);
  });

  it("raises no fault for a tap delivered long after a bus outage", async () => {
    let drained = false;
    const t = await setup({ repliesDrained: async () => drained });
    await t.tick("07:00:00");
    await t.press("06:40:00", "07:05:00");
    drained = true;
    await t.tick("07:06:00");
    expect(t.faults()).toEqual([]);
  });

  it("raises the fault once the waiting replies are taken and none was a check-in", async () => {
    let drained = false;
    const t = await setup({ repliesDrained: async () => drained });
    await t.tick("07:00:00");
    drained = true;
    await t.tick("07:01:00");
    expect(t.faults()).toHaveLength(1);
  });

  it("judges a late tap at once, whatever else is waiting", async () => {
    const t = await setup({ repliesDrained: async () => false });
    await t.press("06:46:00", "07:00:00");
    expect(t.faults()).toHaveLength(1);
  });
});

describe("a tap is not acknowledged before its check-in is durable", () => {
  async function failingStore() {
    const state = { down: false };
    const sent: string[] = [];
    const t = await setup({
      factPersistence: {
        load: async () => undefined,
        flush: async () => {
          if (state.down) throw new Error("schedule.routines_save_failed");
        },
        flushAll: async () => [],
      },
      sendCheckinReply: async (_userId, id) => void sent.push(id),
    });
    return { ...t, state, sent };
  }

  it("fails while the check-in cannot be saved, also when delivered again", async () => {
    const t = await failingStore();
    t.state.down = true;
    await expect(t.press("06:00:00")).rejects.toThrow();
    await expect(t.press("06:00:00")).rejects.toThrow();
    expect(t.sent).toEqual([]);
    t.state.down = false;
    await expect(t.press("06:00:00")).resolves.toBeUndefined();
    // The answer the failed save held back is sent, once.
    await t.press("06:00:00");
    expect(t.sent).toHaveLength(1);
  });

  it("does not depend on saving for a reply of another service", async () => {
    const t = await failingStore();
    t.state.down = true;
    await expect(t.foreignReply()).resolves.toBeUndefined();
  });
});
