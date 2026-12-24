/**
 * The dev runner hands `routine.late_detected` to rules, as the bus does in a deployment
 * (MW-589): one fault per missed routine, also for the wake-up the demo already seeded.
 */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { InMemoryFaultStore } from "@my-wife/rules";
import { SimClock } from "@my-wife/test-kit";
import { seedDemoFaults } from "../src/demo-faults";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "0190a0a0-0000-7000-8000-0000000000f8";

let runner: Runner | undefined;
afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

type Fault = { type: string; status: string; occurredAt: string };

async function send(method: string, url: string, body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: {
      "x-user-id": USER,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; data: Record<string, unknown> };
  expect(json, `${url} ${res.status}`).toMatchObject({ ok: true });
  return json.data;
}

const faults = async () =>
  (await send("GET", `${runner!.urls.rules}/faults?limit=50`)).faults as Fault[];

describe("routine lateness in the dev runner", () => {
  it("opens exactly one fault for a committed routine detected late", async () => {
    // Monday 09:00 in Asia/Ho_Chi_Minh.
    const clock = new SimClock("2026-12-07T02:00:00.000Z");
    const now = () => clock.now();
    runner = await startAll(config, {
      ephemeralPorts: true,
      schedule: { now, readSettings: async () => ({}) },
      rules: { now },
    });
    const { schedule } = runner.urls;
    await send("POST", `${schedule}/weeks`, { firstDay: "2026-12-07" });
    await send("POST", `${schedule}/routines/level-changes`, {
      routineId: "dinner",
      from: "track",
      to: "commit",
    });
    await send("PUT", `${schedule}/routines/dinner`, {
      commit: { method: "button", graceMinutes: 30 },
    });
    // The job has to see the window open, then pass without a check-in (20:00 plus grace).
    for (const at of ["2026-12-07T11:45:00.000Z", "2026-12-07T13:35:00.000Z"]) {
      clock.advanceTo(at);
      await send("POST", `${schedule}/jobs/routines`, {});
    }
    await send("POST", `${schedule}/jobs/routines`, {});

    expect(await faults()).toEqual([
      expect.objectContaining({ type: "routine_missed", status: "pending_reason" }),
    ]);
  });

  it("asks notify about a routine fault; without a linked chat it is not asked", async () => {
    // Monday 09:00 in Asia/Ho_Chi_Minh, outside quiet hours.
    const now = new Date("2026-12-07T02:00:00.000Z");
    const faultStore = new InMemoryFaultStore();
    runner = await startAll(config, {
      ephemeralPorts: true,
      rules: { now: () => now, faultStore },
    });
    await runner.publish({
      id: "late-dinner",
      type: "routine.late_detected",
      userId: USER,
      occurredAt: now.toISOString(),
      schemaVersion: 1,
      payload: {
        routine: "meal",
        faultType: "routine_missed",
        occurredAt: new Date(now.getTime() - 60_000).toISOString(),
        minutesLate: 1,
      },
    } as EventEnvelope);
    await runner.runTrialJob(now);

    const inbox = await send("GET", `${runner.urls.notify}/inbox?limit=20`);
    expect(JSON.stringify(inbox)).toContain(`fault-question-${faultStore.list(USER)[0]!.id}`);
    expect(faultStore.list(USER)[0]!.askedAt).toBeNull();
  });

  it("does not count the seeded demo wake fault a second time", async () => {
    // Saturday 2026-11-28 09:35 local, the clock of the canvas.
    const now = new Date("2026-11-28T02:35:00.000Z");
    const faultStore = new InMemoryFaultStore();
    await seedDemoFaults({ store: faultStore, userId: USER, now, locale: "en" });
    runner = await startAll(config, {
      ephemeralPorts: true,
      rules: { now: () => now, faultStore },
    });
    const lateWake = (id: string, wakeAt: string): EventEnvelope =>
      ({
        id,
        type: "routine.late_detected",
        userId: USER,
        occurredAt: now.toISOString(),
        schemaVersion: 1,
        payload: {
          routine: "wake",
          faultType: "wake_late",
          occurredAt: new Date(Date.parse(wakeAt) + 16 * 60_000).toISOString(),
          minutesLate: 16,
        },
      }) as EventEnvelope;
    const wakeFaults = async () => (await faults()).filter((f) => f.type === "wake_late");
    expect(await wakeFaults()).toHaveLength(1);

    // 06:30 local on Saturday 07/11, the wake-up of the seeded fault.
    await runner.publish(lateWake("late-seeded", "2026-11-06T23:30:00.000Z"));
    expect(await wakeFaults()).toHaveLength(1);

    // Another morning is a fault of its own.
    await runner.publish(lateWake("late-other", "2026-11-27T23:30:00.000Z"));
    expect(await wakeFaults()).toHaveLength(2);
  });

  it("hands a withdrawal to rules, which waives the fault", async () => {
    const now = new Date("2026-12-07T02:00:00.000Z");
    const faultStore = new InMemoryFaultStore();
    runner = await startAll(config, {
      ephemeralPorts: true,
      rules: { now: () => now, faultStore },
    });
    const payload = {
      routine: "wake",
      faultType: "wake_late",
      occurredAt: "2026-12-06T23:16:00.000Z",
      minutesLate: 16,
    };
    for (const type of ["routine.late_detected", "routine.late_withdrawn"]) {
      await runner.publish({
        id: type,
        type,
        userId: USER,
        occurredAt: now.toISOString(),
        schemaVersion: 1,
        payload,
      } as EventEnvelope);
    }

    expect(faultStore.list(USER)).toEqual([
      expect.objectContaining({ status: "final", outcome: "waived_system", waiver: "misread" }),
    ]);
  });
});
