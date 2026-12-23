import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createDb } from "@my-wife/service-kit";
import { createDrizzleUptimeBackend } from "../src/drizzle-uptime";
import { createApp, createDrizzleScheduleStores, migrate } from "../src/index";
import { startUptime } from "../src/uptime";

const url = process.env.DATABASE_URL;
const at = (iso: string) => new Date(iso);

/** Monday 2026-12-21 in Asia/Ho_Chi_Minh (UTC+7). */
const WAKE = "2026-12-20T23:00:00Z";
const LUNCH = "2026-12-21T05:00:00Z";
const BEDTIME_LEAD = "2026-12-21T15:30:00Z";
const EVENING = "2026-12-21T15:40:00Z";
const REMINDERS = [
  "routine.reminder_due",
  "routine.wake_challenge_sent",
  "routine.late_detected",
  "ask.routine_checkin",
];

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("durable check-ins, reminders and habit days (PostgreSQL)", () => {
  const run = `u-${Date.now()}`;
  const users: string[] = [];

  /** One service process: a fresh pool and stores over the same database. */
  function start(userId: string, values: Record<string, unknown>) {
    const handle = createDb(url!);
    const events: EventEnvelope[] = [];
    const sent: string[] = [];
    const clock = { now: at("2026-12-20T22:00:00Z") };
    const app = createApp(loadConfig({ SESSION_SECRET: "k".repeat(32), LOG_LEVEL: "silent" }), {
      ...createDrizzleScheduleStores(handle.db),
      checkinsHeldSince: new Date(0),
      readSettings: async () => values,
      now: () => clock.now,
      publish: (e: EventEnvelope) => void events.push(e),
      sendPhotoRequest: async (_u, _m, challengeId) => void sent.push(challengeId),
      sendWakeMessage: async (_u, m) => void sent.push(m.message.key),
    });
    const call = async (method: "GET" | "POST", path: string, body?: object) => {
      const res = await app.inject({
        method,
        url: path,
        headers: { "x-user-id": userId },
        ...(body ? { payload: body } : {}),
      });
      expect(res.statusCode, `${method} ${path} ${res.body}`).toBeLessThan(300);
      return res.json().data;
    };
    const jobsAt = async () => {
      for (const t of [WAKE, LUNCH]) {
        await app.runWakeJob(at(t));
        await app.runRoutineJob(at(t));
      }
      await app.runSleepJob(at(BEDTIME_LEAD));
      await app.runTaperingReview(at(EVENING));
    };
    const reminders = () => events.filter((e) => REMINDERS.includes(e.type));
    const stop = async () => void (await app.close(), await handle.close());
    return { app, handle, clock, call, jobsAt, events, reminders, sent, stop };
  }

  const user = (name: string) => {
    const id = `${run}-${name}`;
    users.push(id);
    return id;
  };

  beforeAll(async () => {
    const handle = createDb(url!);
    await migrate(handle.db);
    expect(await migrate(handle.db)).toEqual([]);
    await handle.close();
  });
  afterAll(async () => {
    const handle = createDb(url!);
    for (const table of ["routine_def", "routine_level_change", "routine_fact"]) {
      for (const id of users) {
        await handle.db.execute(
          sql`DELETE FROM ${sql.raw(`"schedule"."${table}"`)} WHERE "user_id" = ${id}`,
        );
      }
    }
    await handle.close();
  });

  it("keeps week marks and streaks and sends nothing twice", async () => {
    const userId = user("photo");
    const values = { "routine.wake.level": "commit" };
    const a = start(userId, values);
    await a.call("GET", "/routines");
    await a.call("POST", "/weeks", { firstDay: "2026-12-21" });
    for (let k = 1; k <= 40; k++) {
      const date = new Date(Date.parse("2026-12-21T00:00:00Z") - k * 86_400_000);
      await a.call("POST", "/routines/habit-days", {
        routineId: "lunch",
        date: date.toISOString().slice(0, 10),
        regular: true,
      });
    }
    a.clock.now = at(WAKE);
    await a.app.runWakeJob(a.clock.now);
    const [challengeId] = a.sent;
    await a.call("POST", "/wake/photos", { challengeId, sentAt: "2026-12-20T23:05:00.000Z" });
    await a.call("POST", "/events/photo-graded", {
      id: `graded-${userId}`,
      type: "ai.photo_graded",
      occurredAt: "2026-12-20T23:06:00.000Z",
      userId,
      schemaVersion: 1,
      payload: { challengeId, grade: "pass", gradedAt: "2026-12-20T23:06:00.000Z" },
    });
    a.clock.now = at(LUNCH);
    await a.app.runRoutineJob(a.clock.now);
    expect(await a.call("POST", "/routines/checkins", { routineId: "lunch" })).toEqual({
      recorded: true,
    });
    await a.jobsAt();
    a.clock.now = at(EVENING);
    const before = await a.call("GET", "/routines");
    const wake = before.routines.find((r: { id: string }) => r.id === "wake");
    const lunch = before.routines.find((r: { id: string }) => r.id === "lunch");
    expect([wake.streak, lunch.streak]).toEqual([1, 1]);
    expect(a.reminders().map((e) => e.type)).toEqual(
      expect.arrayContaining([
        "routine.reminder_due",
        "routine.wake_challenge_sent",
        "ask.routine_checkin",
      ]),
    );
    await a.stop();

    const b = start(userId, values);
    b.clock.now = at(EVENING);
    expect(await b.call("GET", "/routines")).toEqual(before);
    // The plan is not durable yet; the jobs only visit users with a week.
    await b.call("POST", "/weeks", { firstDay: "2026-12-21" });
    await b.jobsAt();
    expect(b.reminders()).toEqual([]);
    expect(b.sent).toEqual([]);
    expect(await b.call("POST", "/routines/checkins", { routineId: "lunch" })).toEqual({
      recorded: false,
    });
    await b.stop();
  });

  it.each([
    ["remind", "routine.wake_reminder"],
    ["track", "routine.wake_up"],
  ])("sends the wake message of a %s wake-up once", async (level, key) => {
    const userId = user(level);
    const values = { "routine.wake.level": level };
    const a = start(userId, values);
    await a.call("POST", "/weeks", { firstDay: "2026-12-21" });
    await a.app.runWakeJob(at(WAKE));
    expect(a.sent).toEqual([key]);
    await a.stop();

    const b = start(userId, values);
    await b.call("POST", "/weeks", { firstDay: "2026-12-21" });
    await b.app.runWakeJob(at(WAKE));
    expect(b.sent).toEqual([]);
    await b.stop();
  });

  it("keeps the heartbeat and the outages", async () => {
    const handle = createDb(url!);
    const backend = createDrizzleUptimeBackend(handle.db);
    const clock = { now: at("2026-12-21T04:00:00Z") };
    await (await startUptime(backend, () => clock.now)).beat();
    clock.now = at("2026-12-21T06:00:00Z");
    const { outages } = await startUptime(backend, () => clock.now);
    expect(outages).toContainEqual({ from: at("2026-12-21T04:00:00Z"), to: clock.now });
    await handle.db.execute(sql.raw('DELETE FROM "schedule"."service_outage"'));
    await handle.db.execute(sql.raw('DELETE FROM "schedule"."service_heartbeat"'));
    await handle.close();
  });

  it("isolates facts by user with row-level security", async () => {
    const a = start(user("rls"), {});
    await a.call("POST", "/routines/habit-days", {
      routineId: "lunch",
      date: "2026-12-20",
      regular: true,
    });
    const rows = await a.handle.db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE schedule_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', 'nobody', true)`);
      return tx.execute(sql.raw('SELECT 1 FROM "schedule"."routine_fact"'));
    });
    expect(rows.rows).toHaveLength(0);
    await a.stop();
  });
});
