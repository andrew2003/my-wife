import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { countStreak, type DayOutcome } from "../src/routine-week";
import { createMemoryWakeStore, type WakeChallenge } from "../src/wake";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

describe("countStreak (newest day first)", () => {
  const table: Array<[string, DayOutcome[], number]> = [
    ["no days", [], 0],
    ["today on time only", ["on_time"], 1],
    ["today undecided is skipped", ["none", "on_time", "on_time"], 2],
    ["today undecided, nothing before", ["none"], 0],
    ["today late breaks it", ["late", "on_time", "on_time"], 0],
    ["a late day ends the run", ["on_time", "on_time", "late", "on_time"], 2],
    ["a day without record ends the run", ["on_time", "none", "on_time"], 1],
    ["five in a row", ["none", "on_time", "on_time", "on_time", "on_time", "on_time"], 5],
  ];
  it.each(table)("%s", (_n, outcomes, expected) => {
    expect(countStreak(outcomes)).toBe(expected);
  });
});

async function setup(level: string) {
  const wakeStore = createMemoryWakeStore();
  let clock = "2026-11-25T01:00:00.000Z"; // Wed 08:00 in Ho Chi Minh
  const app = await createApp(config, {
    publish: (_e: EventEnvelope) => undefined,
    readSettings: async () => ({
      "routine.wake.level": level,
      "routine.wake_grace_minutes": 10,
    }),
    now: () => new Date(clock),
    wakeStore,
  });
  const put = (day: string, wakeAt: string, lateMin: number) => {
    const c: WakeChallenge = {
      challengeId: `c-${day}`,
      userId: "u1",
      wakeAt,
      sentAt: wakeAt,
      challengeKey: "k",
      windowEndsAt: new Date(Date.parse(wakeAt) + 60 * 60_000).toISOString(),
      state: "graded",
      receivedAt: new Date(Date.parse(wakeAt) + lateMin * 60_000).toISOString(),
      grade: "pass",
    };
    wakeStore.put(c);
    wakeStore.putDay("u1", day, c.challengeId);
  };
  const streak = async () =>
    (await app.inject({ method: "GET", url: "/routines", headers: H }))
      .json()
      .data.routines.find((r: any) => r.id === "wake").streak as number;
  return { put, streak, setNow: (i: string) => void (clock = i) };
}

describe("wake streak on GET /routines", () => {
  it("is 0 without any record", async () => {
    expect(await (await setup("commit")).streak()).toBe(0);
  });

  it("counts on-time days, skipping a today that has no photo yet", async () => {
    const { put, streak } = await setup("commit");
    put("2026-11-22", "2026-11-21T23:00:00.000Z", 2);
    put("2026-11-23", "2026-11-22T23:00:00.000Z", 5);
    put("2026-11-24", "2026-11-23T23:00:00.000Z", 10);
    expect(await streak()).toBe(3);
  });

  it("includes today once the photo is on time and stops at a late day", async () => {
    const { put, streak } = await setup("commit");
    put("2026-11-22", "2026-11-21T23:00:00.000Z", 30);
    put("2026-11-23", "2026-11-22T23:00:00.000Z", 1);
    put("2026-11-24", "2026-11-23T23:00:00.000Z", 1);
    put("2026-11-25", "2026-11-24T23:00:00.000Z", 1);
    expect(await streak()).toBe(3);
  });

  it("resets when today's photo is late", async () => {
    const { put, streak } = await setup("track");
    put("2026-11-24", "2026-11-23T23:00:00.000Z", 1);
    put("2026-11-25", "2026-11-24T23:00:00.000Z", 20);
    expect(await streak()).toBe(0);
  });

  it("is 0 at remind, where nothing is recorded", async () => {
    const { put, streak } = await setup("remind");
    put("2026-11-24", "2026-11-23T23:00:00.000Z", 1);
    expect(await streak()).toBe(0);
  });
});
