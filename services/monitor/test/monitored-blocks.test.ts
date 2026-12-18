import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import {
  createAccountStandingReader,
  createApp,
  createMonitoredBlocksReader,
  type AccountStanding,
  type MonitoredBlock,
} from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-15T02:00:00.000Z");
const MIN = 60_000;
const at = (min: number) => new Date(T0 + min * MIN);
const GRACE = SETTINGS["monitor.late_start_grace_minutes"].default;

const block: MonitoredBlock = {
  blockId: "b1",
  userId: "u1",
  startsAt: at(0).toISOString(),
  endsAt: at(60).toISOString(),
  dayOff: false,
  leaveGranted: false,
};

async function run(standing: AccountStanding | "unavailable" | undefined) {
  const events: EventEnvelope[] = [];
  const read: string[] = [];
  const app = await createApp(config, {
    now: () => at(GRACE),
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({}),
    listMonitoredBlocks: async () => [block],
    ...(standing === undefined
      ? {}
      : {
          readAccountStanding: async (userId: string) => {
            read.push(userId);
            if (standing === "unavailable") throw new Error("identity down");
            return standing;
          },
        }),
  });
  const result = await app.runLateStartCheck(at(GRACE));
  return { result, read, faults: events.filter((e) => e.type === "fault.detected") };
}

describe("late start gate on the account", () => {
  it.each([
    ["onboarding", { state: "onboarding", commitmentSigned: false }],
    ["onboarding but signed", { state: "onboarding", commitmentSigned: true }],
    ["active but unsigned", { state: "active", commitmentSigned: false }],
    ["suspended", { state: "suspended", commitmentSigned: true }],
  ] as const)("detects no late_start for an account that is %s", async (_n, standing) => {
    const r = await run(standing);
    expect(r.read).toEqual(["u1"]);
    expect(r.faults).toHaveLength(0);
    expect(r.result.tickets).toHaveLength(0);
  });

  it("evaluates the block of an active signed account", async () => {
    const r = await run({ state: "active", commitmentSigned: true });
    expect(r.read).toEqual(["u1"]);
    expect(r.faults).toHaveLength(1);
  });

  it("does not guess when the standing cannot be read", async () => {
    const r = await run("unavailable");
    expect(r.faults).toHaveLength(0);
    expect(r.result.failed).toHaveLength(1);
  });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("account standing reader", () => {
  const reader = (contract: unknown, state = "active") =>
    createAccountStandingReader("http://identity", "http://rules", (async (url: string) => {
      if (url === "http://identity/onboarding/progress") return json({ ok: true, data: { state } });
      if (url === "http://rules/contracts/status") return json({ ok: true, data: contract });
      return json({ ok: false }, 404);
    }) as typeof fetch);

  it("is signed when the open cycle holds a signed contract", async () => {
    expect(await reader({ contractId: "c1", contractRequired: false })("u1")).toEqual({
      state: "active",
      commitmentSigned: true,
    });
  });

  it.each([[null], [{ contractId: null, contractRequired: true }]])(
    "is not signed for %j",
    async (contract) => {
      expect((await reader(contract)("u1")).commitmentSigned).toBe(false);
    },
  );

  it("throws when identity has no answer", async () => {
    const r = createAccountStandingReader("http://i", "http://r", (async () =>
      json({ ok: false }, 500)) as typeof fetch);
    await expect(r("u1")).rejects.toThrow();
  });
});

describe("monitored blocks reader", () => {
  const dayBody = (over: Record<string, unknown> = {}) => ({
    ok: true,
    data: {
      date: "2026-12-15",
      dayOff: false,
      blocks: [
        {
          id: "row1",
          monitored: true,
          occurrence: {
            state: "upcoming",
            startsAt: at(-10).toISOString(),
            endsAt: at(50).toISOString(),
          },
          ...over,
        },
        {
          id: "row2",
          monitored: false,
          occurrence: {
            state: "upcoming",
            startsAt: at(-10).toISOString(),
            endsAt: at(50).toISOString(),
          },
        },
        {
          id: "row3",
          monitored: true,
          occurrence: {
            state: "upcoming",
            startsAt: at(30).toISOString(),
            endsAt: at(90).toISOString(),
          },
        },
      ],
    },
  });

  const make = (body: unknown) => {
    const urls: string[] = [];
    const list = createMonitoredBlocksReader({
      scheduleUrl: "http://schedule",
      listUserIds: async () => ["u1"],
      readSettings: async () => ({ "calendar.time_zone": "Asia/Ho_Chi_Minh" }),
      fetchFn: (async (url: string) => {
        urls.push(url);
        return json(body);
      }) as typeof fetch,
    });
    return { list, urls };
  };

  it("returns the monitored blocks that have started, for the user's local day", async () => {
    const { list, urls } = make(dayBody());
    expect(await list(at(0))).toEqual([
      {
        blockId: "row1:2026-12-15",
        userId: "u1",
        startsAt: at(-10).toISOString(),
        endsAt: at(50).toISOString(),
        dayOff: false,
        leaveGranted: false,
      },
    ]);
    expect(urls).toEqual(["http://schedule/timetable-rows/day/2026-12-15"]);
  });

  it("carries a granted leave", async () => {
    const { list } = make(
      dayBody({
        occurrence: {
          state: "leave_granted",
          startsAt: at(-10).toISOString(),
          endsAt: at(50).toISOString(),
        },
      }),
    );
    expect((await list(at(0)))[0]?.leaveGranted).toBe(true);
  });
});
