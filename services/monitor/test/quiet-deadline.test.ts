import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

/** The week of 2026-11-02 ends at 2026-11-09 00:00 UTC, so its own deadline is 11-16 00:00 UTC. */
const weekClosed: EventEnvelope = {
  id: "evt-w0",
  type: "week.closed",
  occurredAt: "2026-11-09T00:00:00.000Z",
  userId: "u1",
  schemaVersion: 1,
  payload: { weekId: "w0", firstDay: "2026-11-02", weekIndexInCycle: null },
} as EventEnvelope;

async function deadlineOfAskAt(askedAt: string, settings: Record<string, unknown> = {}) {
  const events: EventEnvelope[] = [];
  const app = await createApp(config, {
    now: () => new Date(askedAt),
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({ "monitor.taper_clean_weeks": 1, ...settings }),
  });
  await app.onWeekClosed(weekClosed);
  await app.close();
  const ask = events.find((e) => e.type === "ask.supervision_taper");
  return (ask?.payload as { expiresAt: string } | undefined)?.expiresAt;
}

describe("supervision taper question asked in quiet hours", () => {
  // The default zone is Asia/Ho_Chi_Minh (UTC+7) and the default quiet hours are 23:00-06:30.
  it.each([
    {
      name: "keeps the week deadline when asked outside quiet hours",
      askedAt: "2026-11-09T05:00:00.000Z",
      settings: {},
      expiresAt: "2026-11-16T00:00:00.000Z",
    },
    {
      name: "gives a full week from delivery when the week closed late",
      askedAt: "2026-11-15T16:00:00.000Z",
      settings: {},
      expiresAt: "2026-11-22T23:30:00.000Z",
    },
    {
      name: "counts from delivery when the week deadline already passed",
      askedAt: "2026-11-20T17:30:00.000Z",
      settings: {},
      expiresAt: "2026-11-27T23:30:00.000Z",
    },
    {
      name: "counts from delivery also when the week deadline is after quiet hours",
      askedAt: "2026-11-09T16:00:00.000Z",
      settings: {},
      expiresAt: "2026-11-16T23:30:00.000Z",
    },
    {
      name: "follows the user's quiet hours and time zone",
      askedAt: "2026-11-15T23:30:00.000Z",
      settings: {
        "notify.quiet_hours": { from: "23:00", to: "06:00" },
        "calendar.time_zone": "Europe/London",
      },
      expiresAt: "2026-11-23T06:00:00.000Z",
    },
    {
      name: "keeps the week deadline with empty quiet hours",
      askedAt: "2026-11-15T16:00:00.000Z",
      settings: { "notify.quiet_hours": { from: "00:00", to: "00:00" } },
      expiresAt: "2026-11-16T00:00:00.000Z",
    },
  ])("$name", async ({ askedAt, settings, expiresAt }) => {
    expect(await deadlineOfAskAt(askedAt, settings)).toBe(expiresAt);
  });
});
