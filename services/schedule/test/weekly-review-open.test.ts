import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { WeeklyReviewResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

function setup(settings: Record<string, unknown> = {}) {
  let t = new Date("2026-11-25T08:00:00Z");
  const appP = createApp(config, {
    now: () => t,
    readSettings: async () => settings as never,
    publish: () => undefined,
  });
  return { appP, setNow: (s: string) => (t = new Date(s)) };
}
type App = Awaited<ReturnType<typeof createApp>>;
const post = (app: App, url: string, payload: object) =>
  app.inject({ method: "POST", url, headers: H, payload });

async function openWeek(app: App) {
  const created = await post(app, "/weeks", { firstDay: "2026-11-23" });
  const id = created.json().data.week.id as string;
  await app.inject({ method: "POST", url: `/weeks/${id}/approve`, headers: H });
  return id;
}
async function addTask(app: App, day: string, done: boolean) {
  const res = await post(app, "/tasks", {
    title: "T",
    day,
    kind: "desk",
    estimatedMinutes: 60,
    monitoringProfile: "none",
  });
  const taskId = res.json().data.task.id as string;
  if (done) await post(app, "/tasks/complete", { taskId });
  return taskId;
}
const review = async (app: App, id: string) =>
  app.inject({ method: "GET", url: `/weeks/${id}/review`, headers: H });
const fault = (id: string, type: string, points: number, at: string) => ({
  id: `fr-${id}`,
  type: "fault.recorded",
  occurredAt: at,
  userId: "u1",
  schemaVersion: 1,
  payload: { faultId: id, type, points, occurredAt: at },
});
const ingest = (app: App, e: unknown) =>
  app.inject({ method: "POST", url: "/events/ledger", headers: H, payload: e as object });

describe("weekly review of the open week", () => {
  it("answers 200 for a week that is still open, with the schema", async () => {
    const { appP } = setup();
    const app = await appP;
    const id = await openWeek(app);
    await addTask(app, "2026-11-24", true);
    await addTask(app, "2026-11-24", false);
    await addTask(app, "2026-11-26", false);
    const res = await review(app, id);
    expect(res.statusCode).toBe(200);
    const parsed = WeeklyReviewResponseSchema.parse(res.json());
    if (!parsed.ok) throw new Error("expected ok");
    const r = parsed.data.review;
    expect(r.open).toBe(true);
    expect(r.tasks.planned).toBe(3);
    expect(r.tasks.perDay).toHaveLength(7);
    expect(r.tasks.perDay.find((d: { day: string }) => d.day === "2026-11-24")).toEqual({
      day: "2026-11-24",
      planned: 2,
      completed: 1,
    });
    expect(r.tasks.perDay[0]!.day).toBe("2026-11-23");
    expect(r.faults.scaleMax).toBe(10);
    expect(r.faults.cleanWeekStreak).toBe(0);
    expect(r.late.count).toBe(0);
    expect(r.focus.minutes).toBe(0);
  });

  it("still refuses an unknown week and a foreign user", async () => {
    const { appP } = setup();
    const app = await appP;
    const id = await openWeek(app);
    expect((await review(app, "00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
    const other = await app.inject({
      method: "GET",
      url: `/weeks/${id}/review`,
      headers: { "x-user-id": "u2" },
    });
    expect(other.statusCode).toBe(404);
  });

  it("reads the fault scale maximum from the setting", async () => {
    const { appP } = setup({ "fault.week_scale_max": 25 });
    const app = await appP;
    const id = await openWeek(app);
    const r = (await review(app, id)).json().data.review;
    expect(r.faults.scaleMax).toBe(25);
  });

  it("counts late faults, totals points and picks notes", async () => {
    const { appP } = setup();
    const app = await appP;
    const id = await openWeek(app);
    await ingest(app, fault("f1", "late_start", 2, "2026-11-24T02:00:00Z"));
    await ingest(app, fault("f2", "wake_late", 2, "2026-11-25T00:00:00Z"));
    await ingest(app, fault("f3", "tab_away", 1, "2026-11-25T03:00:00Z"));
    const r = (await review(app, id)).json().data.review;
    expect(r.late.count).toBe(2);
    expect(r.faults.totalPoints).toBe(5);
    expect(r.notes.watchOut.map((n: { messageKey: string }) => n.messageKey)).toEqual(
      expect.arrayContaining(["schedule.review.watch.late", "schedule.review.watch.faults"]),
    );
    expect(r.notes.wentWell.map((n: { messageKey: string }) => n.messageKey)).not.toContain(
      "schedule.review.well.no_faults",
    );
  });

  it("sums focus minutes of ended sessions", async () => {
    const { appP, setNow } = setup();
    const app = await appP;
    const id = await openWeek(app);
    const taskId = await addTask(app, "2026-11-25", false);
    setNow("2026-11-25T08:00:00Z");
    const s = await post(app, "/sessions/start", { taskId, durationMinutes: 25 });
    const sid = s.json().data.session.id as string;
    setNow("2026-11-25T08:25:00Z");
    await post(app, `/sessions/${sid}/stop`, {});
    const r = (await review(app, id)).json().data.review;
    expect(r.focus.minutes).toBe(25);
  });
});
