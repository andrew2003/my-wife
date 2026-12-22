/** A wake check-in is judged by when it was made, not by when it arrives (#1467). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// Wake 06:00 local (UTC+7) on 2026-11-24 is 23:00Z the day before; the grace is 15 minutes.
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const DAY = "2026-11-24";
const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
const at = (minutes: number, seconds = 0) => new Date(WAKE_MS + (minutes * 60 + seconds) * 1000);

type Method = "button" | "photo_challenge";

async function setup(method: Method) {
  const events: EventEnvelope[] = [];
  const replies: { key: string; params: Record<string, unknown> }[] = [];
  let now = at(0);
  const app = await createApp(config, {
    now: () => now,
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({
      "routine.wake.level": "commit",
      "routine.commit.wake": { method, grace_minutes: 15, fault_weight: 3 },
    }),
    generateWakeChallenge: async () => ({
      challengeId: CID,
      key: "routine.wake_challenge.sink",
      params: {},
    }),
    sendPhotoRequest: async () => undefined,
    sendWakeMessage: async () => undefined,
    sendReply: async (_u, m) => void replies.push({ key: m.key, params: m.params }),
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const job = async (when: Date) => {
    now = when;
    await app.runWakeJob(now);
    await app.runRoutineJob(now);
  };
  const post = async (when: Date, url: string, payload: object) => {
    now = when;
    return app.inject({ method: "POST", url, headers: H, payload });
  };
  /** The check-in of the method: made at `made`, reaching schedule at `arrives`. */
  const checkIn = (made: Date, arrives: Date) =>
    method === "button"
      ? post(arrives, "/wake/up", { day: DAY, sentAt: made.toISOString() })
      : post(arrives, "/wake/photos", { challengeId: CID, sentAt: made.toISOString() });
  await job(at(0));
  return {
    job,
    post,
    checkIn,
    replies,
    checkins: () => events.filter((e) => e.type === "routine.checkin_recorded"),
    faults: () =>
      events
        .filter((e) => e.type === "routine.late_detected")
        .map((e) => e.payload as { minutesLate: number }),
  };
}

interface Row {
  name: string;
  made: Date | null;
  arrives: Date;
  /** Job runs before the check-in arrives. */
  jobs: Date[];
  /** A last job after everything, unless the row looks at the verdict before it is due. */
  noLaterJob?: boolean;
  faults: number;
}

const rows: Row[] = [
  { name: "made in time, delivered at once", made: at(10), arrives: at(10), jobs: [], faults: 0 },
  {
    name: "made in the last second of the grace, delivered after the job at the deadline",
    made: at(15, 59),
    arrives: at(16, 10),
    jobs: [at(16)],
    faults: 0,
  },
  {
    name: "made in time, delivered long after with no job in between",
    made: at(14),
    arrives: at(40),
    jobs: [],
    faults: 0,
  },
  {
    name: "made a whole minute past the grace",
    made: at(16),
    arrives: at(16, 5),
    jobs: [at(16)],
    faults: 1,
  },
  { name: "never made", made: null, arrives: at(0), jobs: [at(17)], faults: 1 },
  {
    name: "never made, within the delivery allowance",
    made: null,
    arrives: at(0),
    jobs: [at(16, 59)],
    noLaterJob: true,
    faults: 0,
  },
];

describe.each(["button", "photo_challenge"] as const)("%s wake-up deadline (table)", (method) => {
  it.each(rows)("$name", async ({ made, arrives, jobs, noLaterJob, faults }) => {
    const t = await setup(method);
    for (const when of jobs) await t.job(when);
    if (made) await t.checkIn(made, arrives);
    if (!noLaterJob) await t.job(at(40));
    expect(t.faults()).toHaveLength(faults);
    // The same lateness rounds the same way for both methods: 15 minutes of grace, so 16.
    for (const f of t.faults()) expect(f.minutesLate).toBe(16);
  });
});

describe("the time of an I-am-up tap", () => {
  it("is what the check-in and the answer in chat carry", async () => {
    const t = await setup("button");
    await t.checkIn(at(3), at(12));
    expect(t.checkins().map((e) => e.payload)).toEqual([
      { kind: "wake", at: at(3).toISOString(), minutesLate: 3 },
    ]);
    expect(t.replies).toEqual([
      { key: "routine.wake_recorded_late", params: { time: "06:03", minutes: 3 } },
    ]);
  });

  const fallbacks: [string, object][] = [
    ["is the server time when none is passed", {}],
    ["is never later than the server time", { sentAt: at(90).toISOString() }],
  ];
  it.each(fallbacks)("%s", async (_name, extra) => {
    const t = await setup("button");
    await t.post(at(5), "/wake/up", { day: DAY, ...extra });
    expect(t.checkins().map((e) => e.payload)).toEqual([
      { kind: "wake", at: at(5).toISOString(), minutesLate: 5 },
    ]);
  });

  it("is refused when it is not a time", async () => {
    const t = await setup("button");
    const res = await t.post(at(5), "/wake/up", { day: DAY, sentAt: "06:03" });
    expect(res.statusCode).toBe(400);
    expect(t.checkins()).toHaveLength(0);
  });
});
