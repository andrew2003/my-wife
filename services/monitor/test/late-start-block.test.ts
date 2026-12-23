import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { monitorEvents, SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { createApp, createMonitoredBlocksReader, type MonitoredBlock } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-15T02:00:00.000Z");
const MIN = 60_000;
const at = (min: number) => new Date(T0 + min * MIN);
const GRACE = SETTINGS["monitor.late_start_grace_minutes"].default;

const block = (over: Partial<MonitoredBlock> = {}): MonitoredBlock => ({
  blockId: "row1:2026-12-15",
  userId: "u1",
  title: "Write the report",
  startsAt: at(0).toISOString(),
  endsAt: at(60).toISOString(),
  dayOff: false,
  leaveGranted: false,
  ...over,
});

async function detect(blocks: MonitoredBlock[], opts: { startAt?: number; checkAt?: number } = {}) {
  let nowMs = T0;
  const events: EventEnvelope[] = [];
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({}),
    listMonitoredBlocks: async () => blocks,
  });
  if (opts.startAt !== undefined) {
    nowMs = T0 + opts.startAt * MIN;
    await app.inject({
      method: "POST",
      url: "/sessions/start",
      headers: { "x-user-id": "u1" },
      payload: { taskId: "t1", profile: "checklist_only", deviceId: "dev-a" },
    });
  }
  await app.runLateStartCheck(at(opts.checkAt ?? GRACE));
  return events
    .filter((e) => e.type === "fault.detected")
    .map((e) => monitorEvents["fault.detected"].parse(e.payload));
}

describe("fault.detected of a late start carries its block", () => {
  it("has the title, the expected time and no actual time while the block has not started", async () => {
    const [fault] = await detect([block()]);
    expect(fault?.block).toEqual({
      title: "Write the report",
      expectedAt: at(0).toISOString(),
      actualAt: null,
    });
  });

  it("has the actual time when a session began after the grace period, before the check", async () => {
    const [fault] = await detect([block()], { startAt: GRACE + 1, checkAt: GRACE + 2 });
    expect(fault?.block?.actualAt).toBe(at(GRACE + 1).toISOString());
  });

  it("cuts a title longer than the event allows", async () => {
    const [fault] = await detect([block({ title: "a".repeat(250) })]);
    expect(fault?.block?.title).toBe("a".repeat(200));
  });

  it("is still sent, without a block, when the block has no title", async () => {
    const faults = await detect([block({ title: undefined })]);
    expect(faults).toHaveLength(1);
    expect(faults[0]?.block).toBeUndefined();
  });
});

describe("the monitored blocks reader", () => {
  it("carries the name of the timetable block as its title", async () => {
    const list = createMonitoredBlocksReader({
      scheduleUrl: "http://schedule",
      listUserIds: async () => ["u1"],
      readSettings: async () => ({ "calendar.time_zone": "UTC" }),
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              date: "2026-12-15",
              dayOff: false,
              blocks: [
                {
                  id: "row1",
                  name: "Write the report",
                  monitored: true,
                  occurrence: {
                    state: "upcoming",
                    startsAt: at(0).toISOString(),
                    endsAt: at(60).toISOString(),
                  },
                },
              ],
            },
          }),
        )) as typeof fetch,
    });
    expect((await list(at(1)))[0]?.title).toBe("Write the report");
  });
});
