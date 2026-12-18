import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/app";
import { DEFAULT_WEEKLY_PENALTY_SETTINGS } from "../src/weekly-penalty";
import { InMemoryWeeklyPenaltyStore, type WeeklyPenaltyRecord } from "../src/weekly-fault-penalty";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";

const record = (weekId: string, firstDay: string, points: number, issuedVnd: number) =>
  ({
    id: `r-${weekId}`,
    weekId,
    firstDay,
    sourceEventId: `e-${weekId}`,
    computedAt: "2026-11-09T00:00:00.000Z",
    points,
    faultIds: [],
    thresholds: DEFAULT_WEEKLY_PENALTY_SETTINGS.thresholds,
    weeklyCapVnd: DEFAULT_WEEKLY_PENALTY_SETTINGS.weeklyCapVnd,
    carriedInVnd: 0,
    rawPenaltyVnd: issuedVnd,
    issuedVnd,
    carryOutVnd: 0,
    penaltyId: null,
  }) satisfies WeeklyPenaltyRecord;

describe("GET /weekly-penalties (internal, read by budget for the history)", () => {
  async function app() {
    const weeklyPenaltyStore = new InMemoryWeeklyPenaltyStore();
    await weeklyPenaltyStore.insertOnce(USER, record("w2", "2026-11-02", 4, 50_000));
    await weeklyPenaltyStore.insertOnce(USER, record("w1", "2026-10-19", 6, 100_000));
    await weeklyPenaltyStore.insertOnce(OTHER, record("w9", "2026-11-02", 9, 999_000));
    return createApp(config, { weeklyPenaltyStore });
  }

  it("lists the stored weeks of the user only, with points and the issued amount", async () => {
    const res = await (
      await app()
    ).inject({
      method: "GET",
      url: "/weekly-penalties",
      headers: { "x-user-id": USER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.weeks).toEqual([
      { weekId: "w2", firstDay: "2026-11-02", points: 4, issuedVnd: 50_000 },
      { weekId: "w1", firstDay: "2026-10-19", points: 6, issuedVnd: 100_000 },
    ]);
  });

  it("answers an empty list for a user without weeks and 401 without a user", async () => {
    const a = await app();
    const none = await a.inject({
      method: "GET",
      url: "/weekly-penalties",
      headers: { "x-user-id": "55555555-5555-4555-8555-555555555555" },
    });
    expect(none.json().data.weeks).toEqual([]);
    expect((await a.inject({ method: "GET", url: "/weekly-penalties" })).statusCode).toBe(401);
  });
});
