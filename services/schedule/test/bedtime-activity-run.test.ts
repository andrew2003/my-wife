import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemorySleepStore, type SleepStore } from "../src/sleep";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

// Night of Mon 2026-11-23, user zone UTC+7: bedtime 23:00 = 16:00Z, wake 06:30 = 23:30Z.
const BEDTIME = Date.parse("2026-11-23T16:00:00.000Z");
const MINUTE = 60_000;

/** Local "HH:MM[:SS]" of the night as a UTC instant; hours below 12 are the next morning. */
function at(local: string): string {
  const [h, m, s = 0] = local.split(":").map(Number) as [number, number, number?];
  const minutes = ((h < 12 ? h + 24 : h) - 23) * 60 + m;
  return new Date(BEDTIME + minutes * MINUTE + s * 1000).toISOString();
}

/** One report a minute, both ends included. */
function every(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(at(from)); t <= Date.parse(at(to)); t += MINUTE) {
    out.push(new Date(t).toISOString());
  }
  return out;
}

const settings = (grace: number) => ({
  "routine.sleep.level": "commit",
  "routine.sleep.start": "23:00",
  "routine.wake.time": "06:30",
  "routine.commit.sleep": { method: "web_activity", grace_minutes: grace, fault_weight: 2 },
});

async function setup(
  grace = 15,
  events: EventEnvelope[] = [],
  sleepStore: SleepStore = createMemorySleepStore(),
  publishFails: () => boolean = () => false,
) {
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => {
      if (e.type === "routine.late_detected" && publishFails()) throw new Error("bus down");
      events.push(e);
    },
    readSettings: async () => settings(grace),
    sleepStore,
    now: () => new Date(at("22:00")),
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const report = async (...times: string[]) => {
    const codes: number[] = [];
    for (const time of times) {
      const res = await app.inject({
        method: "POST",
        url: "/sleep/activity",
        headers: H,
        payload: { at: time },
      });
      codes.push(res.statusCode);
    }
    return codes;
  };
  const faults = () =>
    events
      .filter((e) => e.type === "routine.late_detected")
      .map((e) => e.payload as { occurredAt: string; minutesLate: number });
  const reminders = () =>
    events.filter(
      (e) =>
        e.type === "ask.routine_checkin" &&
        (e.payload as { params: Record<string, unknown> }).params.messageKey ===
          "routine.late_night_question",
    );
  return { report, faults, reminders };
}

interface Row {
  name: string;
  grace?: number;
  reports: string[];
  /** `[local occurredAt, minutesLate]`, or null for no fault. */
  fault: [string, number] | null;
}

const rows: Row[] = [
  { name: "a lone report in the morning", reports: [at("22:00"), at("05:30")], fault: null },
  {
    name: "active every minute from bedtime",
    reports: every("23:00", "23:16"),
    fault: ["23:16", 16],
  },
  {
    name: "active until the last second of the grace",
    reports: [...every("23:00", "23:15"), at("23:15:59")],
    fault: null,
  },
  { name: "asleep until the morning", reports: [at("23:05"), at("05:30")], fault: null },
  { name: "a gap of exactly 5 minutes", reports: [at("23:12"), at("23:17")], fault: ["23:17", 17] },
  { name: "a gap of 5 minutes 1 second", reports: [at("23:12"), at("23:17:01")], fault: null },
  {
    name: "a run that starts after the deadline",
    reports: [...every("23:00", "23:05"), ...every("00:00", "01:00")],
    fault: null,
  },
  {
    name: "grace 0, run over bedtime",
    grace: 0,
    reports: [at("22:59"), at("23:01")],
    fault: ["23:01", 1],
  },
  { name: "grace 0, one late input", grace: 0, reports: [at("23:01")], fault: null },
  { name: "a gap over bedtime", reports: [at("22:58"), at("23:20")], fault: null },
  {
    name: "a run that starts before bedtime and stays on",
    reports: every("22:30", "23:20"),
    fault: ["23:16", 16],
  },
  { name: "more reports after the fault", reports: every("23:00", "23:45"), fault: ["23:16", 16] },
];

describe("bedtime_missed needs activity that continues past bedtime plus grace (#1474)", () => {
  it.each(rows)("$name", async ({ grace, reports, fault }) => {
    const { report, faults } = await setup(grace);
    await report(...reports);
    expect(faults().map((f) => [f.occurredAt, f.minutesLate])).toEqual(
      fault ? [[at(fault[0]), fault[1]]] : [],
    );
  });

  it("keeps the late_night label and its one reminder for a lone morning input", async () => {
    const { report, faults, reminders } = await setup();
    await report(at("22:00"), at("05:30"));
    expect(faults()).toEqual([]);
    expect(reminders()).toHaveLength(1);
  });

  it("opens nothing when the run was lost in a restart", async () => {
    const events: EventEnvelope[] = [];
    const store = createMemorySleepStore();
    const before = await setup(15, events, store);
    await before.report(...every("23:00", "23:14"));
    const after = await setup(15, events, store);
    await after.report(...every("23:16", "23:30"));
    expect(after.faults()).toEqual([]);
    expect(after.reminders()).toHaveLength(1);
  });

  it("keeps the first report past the deadline when the publish has to be retried", async () => {
    let down = true;
    const { report, faults } = await setup(15, [], createMemorySleepStore(), () => down);
    await report(...every("23:00", "23:16"));
    down = false;
    await report(at("23:18"));
    expect(faults()).toMatchObject([{ occurredAt: at("23:16"), minutesLate: 16 }]);
  });
});
