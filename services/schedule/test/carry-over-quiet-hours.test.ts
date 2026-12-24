import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

/** Asks a carry-over question at `askedAt` for a task of 2026-11-23. */
async function ask(
  askedAt: string,
  settings: Record<string, unknown> = {},
  extra: { carryOverAskExpiryMs?: number } = {},
) {
  const events: EventEnvelope[] = [];
  let current = new Date("2026-11-23T03:00:00Z");
  const app = await createApp(config, {
    now: () => current,
    publish: (e) => void events.push(e),
    readSettings: async () => ({ "schedule.carry_over_rule": "ask", ...settings }),
    ...extra,
  });
  const created = await app.inject({
    method: "POST",
    url: "/tasks",
    headers: H,
    payload: {
      title: "Write report",
      day: "2026-11-23",
      kind: "desk",
      estimatedMinutes: 30,
      monitoringProfile: "none",
    },
  });
  const id = created.json().data.task.id as string;
  const dayEnd = async (iso: string) => {
    current = new Date(iso);
    await app.inject({ method: "POST", url: "/jobs/day-end" });
  };
  await dayEnd(askedAt);
  const asked = events.find((e) => e.type === "ask.carry_over");
  const expiresAt = (asked?.payload as { expiresAt: string } | undefined)?.expiresAt;
  const carried = () => events.some((e) => e.type === "task.carried");
  return { id, expiresAt, dayEnd, carried };
}

// Default zone Asia/Ho_Chi_Minh (UTC+7), default quiet hours 23:00-06:30.
describe("carry-over question asked in quiet hours", () => {
  it.each([
    // Just after local midnight: quiet hours end at 06:30 local on 24 Nov.
    ["just after midnight", "2026-11-23T17:00:00Z", {}, "2026-11-24T23:30:00.000Z"],
    [
      "with the user's own quiet hours and zone",
      "2026-11-24T00:05:00Z",
      { "calendar.time_zone": "UTC", "notify.quiet_hours": { from: "22:00", to: "08:00" } },
      "2026-11-25T08:00:00.000Z",
    ],
    [
      "with invalid quiet hours, using the default",
      "2026-11-23T17:00:00Z",
      { "notify.quiet_hours": "never" },
      "2026-11-24T23:30:00.000Z",
    ],
  ])("starts its window when quiet hours end: %s", async (_, askedAt, settings, expected) => {
    expect((await ask(askedAt, settings)).expiresAt).toBe(expected);
  });

  it.each([
    ["at the end of quiet hours", "2026-11-23T23:30:00Z", {}],
    [
      "with quiet hours switched off",
      "2026-11-23T17:00:00Z",
      { "notify.quiet_hours": { from: "00:00", to: "00:00" } },
    ],
  ])("counts from the time of asking %s", async (_, askedAt, settings) => {
    const expected = new Date(Date.parse(askedAt) + 86_400_000).toISOString();
    expect((await ask(askedAt, settings)).expiresAt).toBe(expected);
  });

  it("keeps a configured window length", async () => {
    const { expiresAt } = await ask(
      "2026-11-23T17:00:00Z",
      {},
      { carryOverAskExpiryMs: 3_600_000 },
    );
    expect(expiresAt).toBe("2026-11-24T00:30:00.000Z");
  });

  it("stays open until the window has run, then rolls forward", async () => {
    const { dayEnd, carried } = await ask("2026-11-23T17:00:00Z");
    await dayEnd("2026-11-24T23:29:00Z");
    expect(carried()).toBe(false);
    await dayEnd("2026-11-24T23:30:00Z");
    expect(carried()).toBe(true);
  });
});
