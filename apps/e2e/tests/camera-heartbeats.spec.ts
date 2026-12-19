import {
  DayTimetableResponseSchema,
  HeartbeatRequestSchema,
  SessionViewSchema,
} from "@my-wife/contracts";
import { expect, test } from "../support/signed-in";

const SESSION_ID = "0190a0a0-0000-7000-8000-000000000001";
const TASK_ID = "0190a0a0-0000-7000-8000-000000000002";

/** A running work session, checked against the contract the web parses it with. */
function runningSession(now: number) {
  const session = SessionViewSchema.safeParse({
    id: SESSION_ID,
    taskId: TASK_ID,
    startedAt: new Date(now).toISOString(),
    durationMinutes: 25,
    endedAt: null,
    plannedEndAt: new Date(now + 25 * 60_000).toISOString(),
    remainingSeconds: 25 * 60,
    phase: "work",
    monitoringPaused: false,
    break: null,
    pause: null,
    serverNow: new Date(now).toISOString(),
  });
  if (!session.success) {
    throw new Error(`Session mock does not match SessionViewSchema: ${session.error.message}`);
  }
  return session.data;
}

/** Today's timetable holding the session's task as a monitored block that is running. */
function monitoredDay(date: string) {
  return DayTimetableResponseSchema.parse({
    ok: true,
    data: {
      date,
      dayOff: false,
      blocks: [
        {
          id: "0190a0a0-0000-7000-8000-000000000003",
          start: "09:00",
          end: "10:30",
          name: "Camera block",
          type: "task",
          displayType: "work",
          monitored: true,
          repeatDays: ["monday"],
          locked: false,
          pendingChange: null,
          occurrence: {
            id: TASK_ID,
            state: "in_progress",
            startsAt: `${date}T02:00:00.000Z`,
            endsAt: `${date}T03:30:00.000Z`,
            minutesLate: null,
            leaveReason: null,
            routine: null,
          },
        },
      ],
    },
  });
}

test("fake camera: heartbeats only, CPU delegate, no frame leaves the page", async ({ page }) => {
  const heartbeats: Buffer[] = [];
  const others: { type: string; body: Buffer | null }[] = [];
  await page.route("**/*", async (route) => {
    const req = route.request();
    if (req.url().includes("/monitor/heartbeat")) {
      heartbeats.push(req.postDataBuffer() ?? Buffer.alloc(0));
      await route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
      return;
    }
    if (req.method() === "GET" && new URL(req.url()).pathname === `/api/sessions/${SESSION_ID}`) {
      // This scenario is about the camera, not the schedule: the focus screen needs a running session.
      const session = runningSession(Date.now());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, data: { session } }),
      });
      return;
    }
    const day = /^\/api\/timetable-rows\/day\/(.+)$/.exec(new URL(req.url()).pathname)?.[1];
    if (req.method() === "GET" && day) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(monitoredDay(day)),
      });
      return;
    }
    if (req.method() !== "GET") {
      others.push({ type: req.headers()["content-type"] ?? "", body: req.postDataBuffer() });
    }
    await route.continue();
  });

  // The camera starts on its own once the screen shows a running session.
  await page.goto(`/schedule/focus?sessionId=${SESSION_ID}`);
  await expect(page.locator('[data-delegate="CPU"]')).toBeAttached();
  await expect.poll(() => heartbeats.length, { timeout: 30_000 }).toBeGreaterThan(0);

  for (const body of heartbeats) {
    expect(HeartbeatRequestSchema.safeParse(JSON.parse(body.toString("utf8"))).success).toBe(true);
  }
  for (const request of others) {
    expect(request.type).not.toMatch(/image|octet-stream|multipart|video/);
    expect(request.body?.toString("utf8") ?? "").not.toMatch(/data:image|JFIF/);
  }
});
