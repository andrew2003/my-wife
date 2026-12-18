import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import {
  createApp,
  createMonitoredBlocksReader,
  createUserIdsReader,
  type MonitoredBlock,
} from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("user ids reader", () => {
  it("asks identity's internal endpoint as an internal caller", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const read = createUserIdsReader("http://identity", (async (
      url: string,
      init: { headers: Record<string, string> },
    ) => {
      seen.push({ url, headers: init.headers });
      return json({ ok: true, data: { userIds: ["u1", "u2"] } });
    }) as unknown as typeof fetch);
    expect(await read()).toEqual(["u1", "u2"]);
    expect(seen[0]?.url).toBe("http://identity/internal/users");
    expect(seen[0]?.headers["x-internal-service"]).toBe("monitor");
  });

  it("throws when identity has no answer", async () => {
    const read = createUserIdsReader("http://identity", (async () =>
      json({ ok: false }, 500)) as typeof fetch);
    await expect(read()).rejects.toThrow();
  });
});

describe("time zone default of the blocks reader", () => {
  it("uses the default of the settings when the user has none", async () => {
    const urls: string[] = [];
    const list = createMonitoredBlocksReader({
      scheduleUrl: "http://schedule",
      listUserIds: async () => ["u1"],
      readSettings: async () => ({}),
      fetchFn: (async (url: string) => {
        urls.push(url);
        return json({ ok: true, data: { blocks: [] } });
      }) as typeof fetch,
    });
    // 18:00 UTC is already the next day in Asia/Ho_Chi_Minh and still the same day in UTC.
    await list(new Date("2026-12-15T18:00:00Z"));
    const expected = new Intl.DateTimeFormat("en-CA", {
      timeZone: SETTINGS["calendar.time_zone"].default as string,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date("2026-12-15T18:00:00Z"));
    expect(urls).toEqual([`http://schedule/timetable-rows/day/${expected}`]);
  });
});

describe("account standing within one run", () => {
  it("reads the standing once per user even with several late blocks", async () => {
    const T0 = Date.parse("2026-12-15T02:00:00.000Z");
    const blocks: MonitoredBlock[] = ["b1", "b2"].map((blockId, i) => ({
      blockId,
      userId: "u1",
      startsAt: new Date(T0 + i * 1000).toISOString(),
      endsAt: new Date(T0 + 3_600_000).toISOString(),
      dayOff: false,
      leaveGranted: false,
    }));
    const reads: string[] = [];
    const events: EventEnvelope[] = [];
    const now = new Date(T0 + 3_600_000 / 2);
    const app = await createApp(config, {
      now: () => now,
      publish: (e: EventEnvelope) => void events.push(e),
      readSettings: async () => ({}),
      listMonitoredBlocks: async () => blocks,
      readAccountStanding: async (userId: string) => {
        reads.push(userId);
        return { state: "active", commitmentSigned: true };
      },
    });
    await app.runLateStartCheck(now);
    expect(reads).toEqual(["u1"]);
  });
});
