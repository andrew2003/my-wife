/** The calendar of the demo (MW-574, #1381): offline providers over the real schedule and settings. */
import { describe, expect, it } from "vitest";
import {
  createDemoCalendar,
  DEMO_CALENDAR_SETTINGS,
  InMemoryAppleCredentialStore,
  InMemoryLinkStore,
  seedDemoCalendar,
} from "../src/index";

const NOW = new Date("2026-12-22T03:00:00.000Z"); // Tuesday 10:00 in Asia/Ho_Chi_Minh
const ACCOUNT = "demo.user@example.test";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type Block = { id: string; type: "task" | "routine_block"; hour: number; name: string };

const dayBlock = (b: Block) => {
  const stamp = (h: number) => `2026-12-23T${String(h).padStart(2, "0")}:00:00.000Z`;
  return {
    id: `row-${b.id}`,
    start: "09:00",
    end: "10:00",
    name: b.name,
    type: b.type,
    displayType: b.type === "task" ? "work" : "routine",
    monitored: false,
    repeatDays: ["wednesday"],
    locked: true,
    pendingChange: null,
    occurrence: {
      id: b.id,
      state: "upcoming",
      startsAt: stamp(b.hour),
      endsAt: stamp(b.hour + 1),
      minutesLate: null,
      routine: null,
    },
  };
};

function world(overrides: Record<string, unknown> = {}) {
  const settings: Record<string, unknown> = { ...DEMO_CALENDAR_SETTINGS, ...overrides };
  const blocks: Block[] = [
    { id: "task-1", type: "task", name: "Write", hour: 2 },
    { id: "run-1", type: "routine_block", name: "Run", hour: 5 },
  ];
  const fetchFn = (async (input: string | URL) => {
    const url = new URL(input);
    if (url.hostname === "identity") return json({ ok: true, data: { values: settings } });
    const from = url.searchParams.get("from")!;
    const to = url.searchParams.get("to")!;
    const inRange = from <= "2026-12-23" && "2026-12-23" <= to;
    return json({
      ok: true,
      data: {
        from,
        to,
        days: inRange
          ? [
              {
                date: "2026-12-23",
                dayOff: false,
                outcome: "nothing_yet",
                blocks: blocks.map(dayBlock),
              },
            ]
          : [],
      },
    });
  }) as typeof fetch;
  const links = new InMemoryLinkStore();
  const apple = new InMemoryAppleCredentialStore("s".repeat(32));
  const coordinator = createDemoCalendar({
    links,
    apple,
    googleAccount: ACCOUNT,
    services: {
      identityUrl: () => "http://identity",
      scheduleUrl: () => "http://schedule",
      fetch: fetchFn,
    },
  });
  const seed = () => seedDemoCalendar({ links, coordinator, userId: "u1", now: NOW });
  return { coordinator, apple, blocks, settings, seed };
}

describe("demo calendar over the demo schedule", () => {
  it("shows the schedule's events in both web and Google, with nothing differing", async () => {
    const w = world();
    await w.seed();
    const view = await w.coordinator.view("u1");
    expect(view?.web).toEqual({ blocks: 1, routines: 1, reminders: null });
    expect(view?.providers.google).toMatchObject({
      failed: false,
      missing: 0,
      extra: 0,
      different: 0,
      repaired: 0,
      inSync: true,
      week: { blocks: { count: 1 }, routines: { count: 1 }, reminders: null },
    });
    // Apple is chosen but never connected: no column in the table, only the action item.
    expect(view?.providers.apple).toBeUndefined();
    expect(view?.inSync).toBe(true);
    expect((await w.coordinator.openActionItems("u1")).map((i) => i.kind)).toEqual([
      "calendar_not_connected",
    ]);
  });

  it("remembers the events, so a schedule change shows until the next sync", async () => {
    const w = world();
    await w.seed();
    w.blocks[0]!.hour = 3;
    w.blocks.push({ id: "task-2", type: "task", name: "Read", hour: 7 });
    w.blocks.splice(1, 1);
    await w.coordinator.compare("u1", NOW);
    expect((await w.coordinator.view("u1"))?.providers.google).toMatchObject({
      missing: 1,
      extra: 1,
      different: 1,
      inSync: false,
    });
    await w.coordinator.syncNow("u1", "google", NOW);
    await w.coordinator.compare("u1", NOW);
    expect((await w.coordinator.view("u1"))?.providers.google).toMatchObject({
      missing: 0,
      extra: 0,
      different: 0,
      inSync: true,
    });
  });

  it("takes content, interval and the chosen calendars from identity", async () => {
    const w = world({
      "sync.calendar_content": { blocks: true, routines: false, reminder_minutes: 5 },
      "sync.calendar_auto_interval_minutes": 60,
      "sync.calendar_providers": ["google"],
    });
    await w.seed();
    expect((await w.coordinator.view("u1"))?.web).toEqual({
      blocks: 1,
      routines: 0,
      reminders: 1,
    });
    const last = (await w.coordinator.connectionStatus("u1")).google.lastSyncedAt!;
    expect(await w.coordinator.nextAutoSyncAt("u1")).toBe(
      new Date(Date.parse(last) + 60 * 60_000).toISOString(),
    );
    expect(await w.coordinator.openActionItems("u1")).toEqual([]);
  });

  it("has reminders off in the demo settings", () => {
    expect(DEMO_CALENDAR_SETTINGS["sync.calendar_content"]).toEqual({
      blocks: true,
      routines: true,
      reminder_minutes: 0,
    });
    expect(DEMO_CALENDAR_SETTINGS["sync.calendar_providers"]).toEqual(["google", "apple"]);
  });

  it("names the made-up Google account", async () => {
    const w = world();
    await w.seed();
    const status = await w.coordinator.connectionStatus("u1");
    expect(status.google.accountLabel).toBe(ACCOUNT);
    expect(status.apple.accountLabel).toBeNull();
  });

  it("mirrors to Apple once it is connected", async () => {
    const w = world();
    await w.seed();
    await w.apple.save("u1", { appleId: "a@b.test", appPassword: "pw", calendarUrl: "https://x/" });
    const results = await w.coordinator.syncNow("u1", undefined, NOW);
    expect(results.map((r) => [r.provider, r.ok])).toEqual([
      ["google", true],
      ["apple", true],
    ]);
    expect((await w.coordinator.view("u1"))?.providers.apple).toMatchObject({
      repaired: 2,
      inSync: true,
    });
  });
});
