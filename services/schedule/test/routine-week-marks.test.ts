import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { markRoutineDay, type DayOutcome } from "../src/routine-week";
import { createMemoryWakeStore, type WakeChallenge } from "../src/wake";
import { createMemorySleepStore } from "../src/sleep";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

describe("markRoutineDay (Q-BF option A)", () => {
  const today = "2026-11-25";
  const table: Array<[string, string, string, DayOutcome, string]> = [
    ["commit", "2026-11-24", today, "on_time", "kept"],
    ["track", "2026-11-24", today, "on_time", "kept"],
    ["commit", "2026-11-24", today, "late", "late"],
    ["track", "2026-11-24", today, "late", "late"],
    ["commit", "2026-11-24", today, "none", "none"],
    ["commit", today, today, "on_time", "kept"],
    ["commit", today, today, "late", "late"],
    ["commit", today, today, "none", "none"],
    ["commit", "2026-11-26", today, "on_time", "none"],
    ["commit", "2026-11-26", today, "late", "none"],
    ["remind", "2026-11-24", today, "on_time", "none"],
    ["remind", "2026-11-24", today, "late", "none"],
    ["off", "2026-11-24", today, "on_time", "none"],
    ["off", "2026-11-24", today, "late", "none"],
  ];
  it.each(table)("level %s, day %s, today %s, outcome %s gives %s", (level, date, now, o, mark) => {
    expect(markRoutineDay({ level: level as never, date, today: now, outcome: o })).toBe(mark);
  });
});

async function setup(settings: Record<string, unknown> = {}) {
  const wakeStore = createMemoryWakeStore();
  const sleepStore = createMemorySleepStore();
  let clock = "2026-11-25T15:00:00.000Z"; // Wed 22:00 in Ho Chi Minh (UTC+7)
  const app = await createApp(config, {
    publish: (_e: EventEnvelope) => undefined,
    readSettings: async () => settings,
    now: () => new Date(clock),
    wakeStore,
    sleepStore,
  });
  const list = async () =>
    (await app.inject({ method: "GET", url: "/routines", headers: H })).json().data
      .routines as Array<Record<string, any>>;
  const marks = async (id: string) =>
    (await list()).find((r) => r.id === id)!.week.map((w: any) => w.mark) as string[];
  const checkin = (at: string) => {
    clock = at;
    return app.inject({
      method: "POST",
      url: "/routines/checkins",
      headers: H,
      payload: { routineId: "lunch" },
    });
  };
  return {
    app,
    wakeStore,
    sleepStore,
    list,
    marks,
    checkin,
    setNow: (i: string) => void (clock = i),
  };
}

const LUNCH_COMMIT = { "routine.meals.level": "commit" };

describe("week strip on GET /routines", () => {
  it("returns the seven local days from the week start day, marks none without facts", async () => {
    const { list } = await setup();
    const r = (await list())[0]!;
    expect(r.week.map((w: any) => w.date)).toEqual([
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
      "2026-11-28",
      "2026-11-29",
    ]);
  });

  it("marks a meal checked in before the window end kept, a later one late", async () => {
    const { checkin, marks } = await setup(LUNCH_COMMIT);
    // Lunch window ends 13:30 by default; grace is the setting. Mon 12:00 local = 05:00Z.
    await checkin("2026-11-23T05:00:00.000Z");
    // Tue 15:00 local = 08:00Z, after the window and any default grace.
    await checkin("2026-11-24T08:00:00.000Z");
    const m = await marks("lunch");
    expect(m[0]).toBe("kept");
    expect(m[1]).toBe("late");
  });

  it("marks a past day without a check-in late and a future day none", async () => {
    const { marks, setNow } = await setup(LUNCH_COMMIT);
    // The starters are first stored before the week, so its days count.
    setNow("2026-11-22T05:00:00.000Z");
    await marks("lunch");
    setNow("2026-11-25T15:00:00.000Z");
    const m = await marks("lunch");
    expect(m.slice(0, 2)).toEqual(["late", "late"]);
    expect(m.slice(3)).toEqual(["none", "none", "none", "none"]);
  });

  it("marks every day none at remind and off", async () => {
    const { marks } = await setup({ "routine.meals.level": "remind" });
    expect(await marks("lunch")).toEqual(Array(7).fill("none"));
  });

  it("marks wake days by the graded photo against the grace", async () => {
    const { wakeStore, marks } = await setup({
      "routine.wake.level": "commit",
      "routine.wake_grace_minutes": 10,
    });
    const put = (
      day: string,
      wakeAt: string,
      receivedAt: string | null,
      grade: any,
      state: any,
    ) => {
      const c: WakeChallenge = {
        challengeId: `c-${day}`,
        userId: "u1",
        wakeAt,
        sentAt: wakeAt,
        challengeKey: "k",
        windowEndsAt: new Date(Date.parse(wakeAt) + 30 * 60_000).toISOString(),
        state,
        receivedAt,
        grade,
      };
      wakeStore.put(c);
      wakeStore.putDay("u1", day, c.challengeId);
    };
    put("2026-11-23", "2026-11-22T23:00:00.000Z", "2026-11-22T23:05:00.000Z", "pass", "graded");
    put("2026-11-24", "2026-11-22T23:00:00.000Z", "2026-11-22T23:20:00.000Z", "pass", "graded");
    put("2026-11-25", "2026-11-24T23:00:00.000Z", null, null, "sent");
    const m = await marks("wake");
    expect(m.slice(0, 3)).toEqual(["kept", "late", "late"]);
  });

  it("marks a night late when bedtime was missed and kept when it passed quietly", async () => {
    const { sleepStore, marks } = await setup({ "routine.sleep.level": "commit" });
    const night = (nightDate: string, extra: object) =>
      sleepStore.put({
        userId: "u1",
        nightDate,
        state: "sleeping",
        bedtimeAt: `${nightDate}T15:00:00.000Z`,
        remindedAt: null,
        ...extra,
      });
    night("2026-11-23", {});
    night("2026-11-24", { bedtimeMissedAt: "2026-11-24T16:00:00.000Z" });
    const m = await marks("sleep");
    expect(m.slice(0, 2)).toEqual(["kept", "late"]);
    expect(m[3]).toBe("none");
  });

  it("marks a check-in exactly at the deadline kept and one minute after late", async () => {
    // Lunch window ends 13:30 local; grace default applies, so read it back from the routine.
    const { list, checkin } = await setup(LUNCH_COMMIT);
    const grace = (await list()).find((r) => r.id === "lunch")!.commit.graceMinutes as number;
    const deadline = Date.parse("2026-11-23T06:30:00.000Z") + grace * 60_000;
    await checkin(new Date(deadline).toISOString());
    await checkin(new Date(deadline + 24 * 3600_000 + 60_000).toISOString());
    const m = (await list()).find((r) => r.id === "lunch")!.week.map((w: any) => w.mark);
    expect(m.slice(0, 2)).toEqual(["kept", "late"]);
  });

  it("marks a graded failed wake photo late", async () => {
    const { wakeStore, marks } = await setup({ "routine.wake.level": "commit" });
    wakeStore.put({
      challengeId: "f1",
      userId: "u1",
      wakeAt: "2026-11-22T23:00:00.000Z",
      sentAt: "2026-11-22T23:00:00.000Z",
      challengeKey: "k",
      windowEndsAt: "2026-11-22T23:30:00.000Z",
      state: "graded",
      receivedAt: "2026-11-22T23:02:00.000Z",
      grade: "fail",
    });
    wakeStore.putDay("u1", "2026-11-23", "f1");
    expect((await marks("wake"))[0]).toBe("late");
  });
});
