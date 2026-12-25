import { describe, expect, it } from "vitest";
import { ActionItemReportSchema, type CalendarProvider } from "@my-wife/contracts";
import {
  CalendarCoordinator,
  diffEvents,
  type CalendarItem,
  type CalendarSource,
  type ProviderCalendar,
  type ProviderEvent,
} from "../src";

const T0 = new Date("2026-11-27T00:00:00Z");
const SOURCE: CalendarSource[] = [
  {
    id: "a",
    kind: "block",
    title: "Write",
    startsAt: "2026-11-30T02:00:00Z",
    endsAt: "2026-11-30T03:00:00Z",
  },
  {
    id: "b",
    kind: "routine",
    title: "Run",
    startsAt: "2026-11-30T05:00:00Z",
    endsAt: "2026-11-30T06:00:00Z",
  },
];
const ev = (id: string, title = id): ProviderEvent => ({
  id,
  title,
  startsAt: "2026-11-30T02:00:00Z",
  endsAt: "2026-11-30T03:00:00Z",
  reminderMinutes: 0,
});

/** A provider with its own event store; reconcile repairs it unless `stuck`. */
function store(
  initial: ProviderEvent[],
  opts: { stuck?: boolean; failReconcile?: boolean; failList?: boolean } = {},
) {
  let events = [...initial];
  const provider: ProviderCalendar = {
    upsert: async () => {},
    remove: async () => {},
    reconcile: async (_u, items: CalendarItem[]) => {
      if (opts.failReconcile) throw new Error("boom");
      if (!opts.stuck) {
        events = items.map((i) => ({
          id: i.id,
          title: i.title,
          startsAt: i.startsAt,
          endsAt: i.endsAt,
          reminderMinutes: i.reminderMinutes ?? 0,
        }));
      }
    },
    verify: async (_u, items: CalendarItem[]) => {
      if (opts.failList) throw new Error("list failed");
      const expected = items.map((i) => ({
        id: i.id,
        title: i.title,
        startsAt: i.startsAt,
        endsAt: i.endsAt,
        reminderMinutes: i.reminderMinutes ?? 0,
      }));
      return { providerCount: events.length, ...diffEvents(expected, events) };
    },
  };
  return provider;
}

const web = (): ProviderEvent[] =>
  SOURCE.map((s) => ({
    id: s.id,
    title: s.title,
    startsAt: s.startsAt,
    endsAt: s.endsAt,
    reminderMinutes: 0,
  }));

function setup(
  providers: Partial<Record<CalendarProvider, ProviderCalendar>>,
  chosen: CalendarProvider[] = ["google", "apple"],
) {
  return new CalendarCoordinator({
    providers,
    chosen: async () => chosen,
    source: async () => SOURCE,
    content: async () => ({ blocks: true, routines: true, reminder_minutes: 0 }),
    autoIntervalMinutes: async () => 15,
  });
}

describe("diffEvents", () => {
  it.each([
    ["same", web(), web(), { missing: [], extra: [], different: [] }],
    ["missing", web(), [web()[0]!], { missing: ["b"], extra: [], different: [] }],
    ["extra", web(), [...web(), ev("z")], { missing: [], extra: ["z"], different: [] }],
    [
      "different",
      web(),
      [web()[0]!, { ...web()[1]!, title: "Edited" }],
      { missing: [], extra: [], different: ["b"] },
    ],
  ])("%s", (_n, expected, actual, out) => {
    expect(diffEvents(expected, actual)).toEqual(out);
  });
});

describe("reconciliation table", () => {
  it("proves web, Google and Apple hold the same events", async () => {
    const c = setup({ google: store(web()), apple: store(web()) });
    await c.syncNow("u1", undefined, T0);
    const r = c.reconciliation("u1")!;
    expect(r.at).toBe(T0.toISOString());
    expect(r.webCount).toBe(2);
    expect(r.inSync).toBe(true);
    expect(r.providers.google).toMatchObject({
      providerCount: 2,
      repaired: 0,
      remaining: 0,
      inSync: true,
    });
    expect(r.providers.apple).toMatchObject({
      providerCount: 2,
      repaired: 0,
      remaining: 0,
      inSync: true,
    });
    expect(c.actionItems("u1")).toEqual([]);
  });

  it("repairs an edited event and lists one repaired difference", async () => {
    const c = setup({
      google: store([web()[0]!, { ...web()[1]!, title: "Edited" }]),
      apple: store(web()),
    });
    await c.syncNow("u1", undefined, T0);
    const g = c.reconciliation("u1")!.providers.google!;
    expect(g.repaired).toBe(1);
    expect(g.differences).toEqual({ missing: [], extra: [], different: ["b"] });
    expect(g.remaining).toBe(0);
    expect(g.inSync).toBe(true);
    expect(c.actionItems("u1")).toEqual([]);
  });

  it("counts missing and extra events as repaired", async () => {
    const c = setup({ google: store([web()[0]!, ev("z")]) }, ["google"]);
    await c.syncNow("u1", undefined, T0);
    expect(c.reconciliation("u1")!.providers.google).toMatchObject({ repaired: 2, remaining: 0 });
  });
});

describe("never silent", () => {
  it("an unrepaired mismatch creates a valid action item", async () => {
    const c = setup({ google: store([], { stuck: true }), apple: store(web()) });
    await c.syncNow("u1", undefined, T0);
    expect(c.reconciliation("u1")!.inSync).toBe(false);
    const items = c.actionItems("u1");
    expect(items).toHaveLength(1);
    const item = ActionItemReportSchema.parse(items[0]);
    expect(item).toMatchObject({
      kind: "channel_unhealthy",
      ownerService: "sync",
      ref: "calendar:google",
    });
    expect(item.title.key).toBe("sync.calendar.action.mismatch");
    expect(item.title.params).toMatchObject({ provider: "Google", count: 2 });
  });

  it("a failed provider creates an action item and the other is unaffected", async () => {
    const c = setup({ google: store(web()), apple: store(web(), { failReconcile: true }) });
    await c.syncNow("u1", undefined, T0);
    const items = c.actionItems("u1");
    expect(items.map((i) => i.ref)).toEqual(["calendar:apple"]);
    expect(items[0]!.title.key).toBe("sync.calendar.action.failed");
    expect(items[0]!.title.params).toEqual({ provider: "Apple" });
    expect(c.reconciliation("u1")!.providers.apple).toMatchObject({ failed: true, inSync: false });
    expect(c.reconciliation("u1")!.inSync).toBe(false);
  });

  it("a calendar failure for Google names it as the brand", async () => {
    const c = setup({ google: store(web(), { failReconcile: true }) }, ["google"]);
    await c.syncNow("u1", undefined, T0);
    expect(c.actionItems("u1")[0]!.title).toEqual({
      key: "sync.calendar.action.failed",
      params: { provider: "Google" },
    });
  });

  it("a provider that cannot read its events is a failure, not a pass", async () => {
    const c = setup({ google: store(web(), { failList: true }) }, ["google"]);
    await c.syncNow("u1", undefined, T0);
    expect(c.actionItems("u1")).toHaveLength(1);
  });

  it("a provider without verify cannot prove equality: action item", async () => {
    const p: ProviderCalendar = {
      upsert: async () => {},
      remove: async () => {},
      reconcile: async () => {},
    };
    const c = setup({ google: p }, ["google"]);
    await c.syncNow("u1", undefined, T0);
    expect(c.actionItems("u1")).toHaveLength(1);
  });

  it("the item disappears once a later sync succeeds", async () => {
    let fail = true;
    const inner = store(web());
    const flaky: ProviderCalendar = {
      ...inner,
      reconcile: async (u, i, n) => {
        if (fail) throw new Error("boom");
        await inner.reconcile(u, i, n);
      },
    };
    const c = setup({ google: flaky }, ["google"]);
    await c.syncNow("u1", undefined, T0);
    expect(c.actionItems("u1")).toHaveLength(1);
    fail = false;
    await c.syncNow("u1", undefined, new Date(T0.getTime() + 60_000));
    expect(c.actionItems("u1")).toEqual([]);
  });

  it("never leaks the error text or secrets into the item", async () => {
    const p = store(web(), { failReconcile: true });
    const c = setup({ google: p }, ["google"]);
    await c.syncNow("u1", undefined, T0);
    expect(JSON.stringify(c.actionItems("u1"))).not.toContain("boom");
  });
});

describe("routes", () => {
  it("serve the reconciliation and the action items; 401 without a user", async () => {
    const { loadConfig } = await import("@my-wife/config");
    const { createApp } = await import("../src");
    const c = setup({ google: store([], { stuck: true }) }, ["google"]);
    const app = await createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
      {
        calendar: { coordinator: c, now: () => T0 },
      },
    );
    const h = { "x-user-id": "u1" };
    await app.inject({ method: "POST", url: "/sync/calendar/now", headers: h, payload: {} });
    const rec = await app.inject({
      method: "GET",
      url: "/sync/calendar/reconciliation",
      headers: h,
    });
    expect(rec.json().data.inSync).toBe(false);
    const ai = await app.inject({ method: "GET", url: "/sync/calendar/action-items", headers: h });
    expect(ai.json().data.items).toHaveLength(1);
    for (const url of ["/sync/calendar/reconciliation", "/sync/calendar/action-items"]) {
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    }
    await app.close();
  });
});

describe("locales", () => {
  it("have the action item titles in vi and en", async () => {
    const en = (await import("../src/locales/en.json")).default as Record<string, string>;
    const vi = (await import("../src/locales/vi.json")).default as Record<string, string>;
    for (const k of ["sync.calendar.action.failed", "sync.calendar.action.mismatch"]) {
      expect(en[k]).toBeTruthy();
      expect(vi[k]).toBeTruthy();
    }
  });
});
