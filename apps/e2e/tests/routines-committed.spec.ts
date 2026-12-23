import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createUserSettingsReaders } from "@my-wife/rules";
import { SimClock } from "@my-wife/test-kit";
// The dev runner exports no package entry point; the scenario mounts it from its sources.
import { mountTrialJob, startAll } from "../../dev-runner/src/runner";

/**
 * Scenario 4, committed routines (docs/spec/22-routines.md sections 1 and 7, acceptance 7 to 9)
 * on simulated time, one user in the default zone, Asia/Ho_Chi_Minh.
 *
 * Dinner (window 18:30 to 20:00) is raised to `commit` with the button method, a grace of 30
 * minutes and its own fault weight:
 *   - a missed check-in opens a `routine_missed` fault, a check-in in time opens none;
 *   - a lowering shows as pending, keeps the routine at `commit` and can be cancelled;
 *   - a lowering that is not cancelled applies from Monday 00:00 local, not before.
 *
 * The schedule and rules services run through the dev runner. No event is bridged here: the way
 * from `routine.late_detected` to the fault is the runner's own. The routine job runs every five
 * minutes of simulated time, so no day is skipped. The steps build on the previous ones.
 */
async function step(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    throw new Error(`step failed: ${name}`, { cause: err });
  }
}

const USER = "0190a0a0-0000-7000-8000-0000000000f6";
const FIRST_DAY = "2026-12-07"; // a Monday
const MIN = 60_000;
const GRACE = 30;
/** Differs from the registry default, so the fault shows the weight set for dinner. */
const WEIGHT = 4;
/** An instant given as local date and time of the user. */
const local = (date: string, time: string) => new Date(`${date}T${time}:00+07:00`).toISOString();
const NEXT_WEEK = local("2026-12-14", "00:00");
const WEEK_AFTER = local("2026-12-21", "00:00");

type Fault = {
  id: string;
  type: string;
  status: string;
  outcome?: string | null;
  points: number;
  occurredAt: string;
  faultDeadline: string;
};
type Routine = {
  id: string;
  level: string;
  pendingChange: { to: string; effectiveFrom: string } | null;
};
// Responses are read untyped on purpose: the scenario checks the outcome, not the schema.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = { ok: boolean; data: Record<string, any> };

const clock = new SimClock(local(FIRST_DAY, "09:00"));
const events: EventEnvelope[] = [];
let runner: Awaited<ReturnType<typeof startAll>>;

/** Like the web app, a request without a body declares no content type. */
const send = (method: string, url: string, payload?: unknown) => {
  const bodyless = method === "GET" || method === "DELETE";
  return fetch(url, {
    method,
    headers: {
      "x-user-id": USER,
      ...(bodyless ? {} : { "content-type": "application/json" }),
    },
    ...(bodyless ? {} : { body: JSON.stringify(payload ?? {}) }),
  });
};

beforeAll(async () => {
  const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
  const now = () => clock.now();
  const publish = (e: EventEnvelope) => void events.push(e);
  // Identity's URL is read per request: the runner assigns it while the services start.
  const userSettings = createUserSettingsReaders({ identityUrl: () => runner.urls.identity });
  runner = await startAll(config, {
    ephemeralPorts: true,
    schedule: { now, readSettings: async () => ({}), publish },
    rules: { now, readWeekCalendar: userSettings.readWeekCalendar, publish },
  });
  // The rules job finalises faults past their deadline.
  mountTrialJob(runner, clock, 60 * MIN);
  clock.scheduleEvery(
    5 * MIN,
    async () => void (await send("POST", `${runner.urls.schedule}/jobs/routines`)),
  );
});
afterAll(async () => {
  await runner?.stop();
});

const data = async (res: Response) => {
  const body = (await res.json()) as Json;
  expect(body, `${res.url} ${res.status}`).toMatchObject({ ok: true });
  return body.data;
};
const at = (date: string, time: string) => clock.advanceTo(local(date, time));
const dinner = async () => {
  const { routines } = await data(await send("GET", `${runner.urls.schedule}/routines`));
  return (routines as Routine[]).find((r) => r.id === "dinner")!;
};
/** Changes dinner's level the way the Routines screen does. */
const setLevel = async (from: string, to: string) =>
  (
    await data(
      await send("POST", `${runner.urls.schedule}/routines/level-changes`, {
        routineId: "dinner",
        from,
        to,
      }),
    )
  ).change;
const cancelChange = () => send("DELETE", `${runner.urls.schedule}/routines/level-changes/dinner`);
const faults = async () =>
  (await data(await send("GET", `${runner.urls.rules}/faults?limit=50`))).faults as Fault[];
/** The local days that have a fault, oldest first (20:30 local is the same day in UTC). */
const faultDays = async () => (await faults()).map((f) => f.occurredAt.slice(0, 10)).sort();
const lateEvents = () => events.filter((e) => e.type === "routine.late_detected");
const december = (...days: number[]) => days.map((d) => `2026-12-${String(d).padStart(2, "0")}`);

it("routines: a committed routine opens a fault, and lowering it waits and can be cancelled", async () => {
  await step("raising dinner to commit applies at once, with its own settings", async () => {
    await data(
      await send("POST", `${runner.urls.schedule}/weeks`, {
        firstDay: FIRST_DAY,
      }),
    );
    expect(await dinner()).toMatchObject({ level: "track", pendingChange: null });
    expect(await setLevel("track", "commit")).toMatchObject({
      from: "track",
      to: "commit",
      effectiveFrom: clock.now().toISOString(),
    });
    await data(
      await send("PUT", `${runner.urls.schedule}/routines/dinner`, {
        commit: { method: "button", graceMinutes: GRACE, faultWeight: WEIGHT },
      }),
    );
    expect(await dinner()).toMatchObject({
      level: "commit",
      commit: { method: "button", graceMinutes: GRACE, faultWeight: WEIGHT },
    });
  });

  await step("Monday: a missed check-in opens a fault once the grace has passed", async () => {
    await at(FIRST_DAY, "20:30");
    expect(lateEvents()).toEqual([]);
    expect(await faults()).toEqual([]);
    await at(FIRST_DAY, "20:35");
    expect(lateEvents()).toHaveLength(1);
    expect(lateEvents()[0]!.payload).toMatchObject({
      routine: "meal",
      faultType: "routine_missed",
      occurredAt: local(FIRST_DAY, "20:30"),
      weight: WEIGHT,
    });
    expect(await faults()).toEqual([
      expect.objectContaining({
        type: "routine_missed",
        status: "pending_reason",
        points: 0,
        occurredAt: local(FIRST_DAY, "20:30"),
      }),
    ]);
  });

  await step("Tuesday: a check-in in time opens no fault", async () => {
    await at("2026-12-08", "19:00");
    const res = await send("POST", `${runner.urls.schedule}/routines/checkins`, {
      routineId: "dinner",
    });
    expect(await data(res)).toMatchObject({ recorded: true });
    await at("2026-12-08", "23:00");
    expect(await faultDays()).toEqual(december(7));
  });

  await step("Wednesday: a lowering is pending and dinner stays committed", async () => {
    await at("2026-12-09", "09:00");
    expect(await setLevel("commit", "track")).toMatchObject({
      from: "commit",
      to: "track",
      effectiveFrom: NEXT_WEEK,
    });
    expect(await dinner()).toMatchObject({
      level: "commit",
      pendingChange: { to: "track", effectiveFrom: NEXT_WEEK },
    });
    // The pending change does not avoid tonight's fault.
    await at("2026-12-09", "20:35");
    expect(await faultDays()).toEqual(december(7, 9));
  });

  await step("Thursday: cancelling removes the pending change", async () => {
    await at("2026-12-10", "09:00");
    expect(await data(await cancelChange())).toMatchObject({ cancelled: true });
    expect(await dinner()).toMatchObject({ level: "commit", pendingChange: null });
    const again = await cancelChange();
    expect(again.status).toBe(404);
    expect(await again.json()).toMatchObject({ error: { code: "schedule.no_pending_change" } });
  });

  await step("the cancelled lowering does not apply the next week", async () => {
    await at("2026-12-14", "20:35");
    expect(await dinner()).toMatchObject({ level: "commit", pendingChange: null });
    expect(await faultDays()).toEqual(december(7, 9, 10, 11, 12, 13, 14));
  });

  await step("a kept lowering holds until the week ends, Sunday included", async () => {
    await at("2026-12-15", "09:00");
    expect(await setLevel("commit", "track")).toMatchObject({ effectiveFrom: WEEK_AFTER });
    await at("2026-12-20", "23:55");
    expect(await dinner()).toMatchObject({
      level: "commit",
      pendingChange: { to: "track", effectiveFrom: WEEK_AFTER },
    });
    expect(await faultDays()).toEqual(december(7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20));
  });

  await step("it applies from the next week: a missed dinner opens no fault", async () => {
    await at("2026-12-21", "23:00");
    expect(await dinner()).toMatchObject({ level: "track", pendingChange: null });
    expect(await faultDays()).toEqual(december(7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20));
    expect(lateEvents()).toHaveLength(13);
  });

  await step("an unanswered fault ends final with the weight set for dinner", async () => {
    const monday = (await faults()).find((f) => f.occurredAt === local(FIRST_DAY, "20:30"))!;
    expect(Date.parse(monday.faultDeadline)).toBeLessThan(clock.now().getTime());
    expect(monday).toMatchObject({ status: "final", outcome: "kept", points: WEIGHT });
  });
});
