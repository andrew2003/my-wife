import { describe, expect, it } from "vitest";
import type { ActionItemReport, CalendarProvider } from "@my-wife/contracts";
import { CalendarCoordinator } from "../src/calendar/calendar-coordinator";
import { createActionItemPublisher } from "../src/calendar/publish-action-items";

const NOW = new Date("2026-11-28T02:35:00.000Z");

function setup(connected: CalendarProvider[], chosen: CalendarProvider[] = ["google", "apple"]) {
  const published: { userId: string; items: ActionItemReport[] }[] = [];
  const linked = new Set(connected);
  const coordinator = new CalendarCoordinator({
    providers: {},
    chosen: async () => chosen,
    source: async () => [],
    content: async () => ({ blocks: true, routines: true, reminder_minutes: 0 }),
    autoIntervalMinutes: async () => 15,
    connected: async (_u, p) => linked.has(p),
    publishActionItems: async (userId, items) => void published.push({ userId, items }),
  });
  return { coordinator, published, linked };
}

describe("calendar not connected", () => {
  it("is an item of its own kind for each chosen provider without a connection", async () => {
    const { coordinator } = setup(["google"]);
    expect(await coordinator.openActionItems("u1")).toEqual([
      {
        kind: "calendar_not_connected",
        ownerService: "sync",
        ref: "calendar:apple",
        title: { key: "sync.calendar.action.not_connected", params: { provider: "Apple" } },
        dueAt: null,
        link: "/schedule/calendar",
      },
    ]);
  });

  it("is not raised for a provider the user did not choose", async () => {
    const { coordinator } = setup([], []);
    expect(await coordinator.openActionItems("u1")).toEqual([]);
  });

  it("is published after a sync and gone once the calendar is connected", async () => {
    const { coordinator, published, linked } = setup(["google"]);
    await coordinator.syncNow("u1", undefined, NOW);
    expect(published.at(-1)?.items.map((i) => i.kind)).toEqual(["calendar_not_connected"]);
    linked.add("apple");
    await coordinator.syncNow("u1", undefined, NOW);
    expect(published.at(-1)).toEqual({ userId: "u1", items: [] });
  });

  it("does not fail the sync when publishing fails", async () => {
    const coordinator = new CalendarCoordinator({
      providers: {},
      chosen: async () => [],
      source: async () => [],
      content: async () => ({ blocks: true, routines: true, reminder_minutes: 0 }),
      autoIntervalMinutes: async () => 15,
      publishActionItems: async () => {
        throw new Error("down");
      },
    });
    await expect(coordinator.syncNow("u1", undefined, NOW)).resolves.toEqual([]);
  });
});

describe("action item publisher", () => {
  it("puts the complete set of the owner to notify", async () => {
    const calls: [string, RequestInit][] = [];
    const publish = createActionItemPublisher("http://notify", async (url, init) => {
      calls.push([String(url), init!]);
      return new Response("{}");
    });
    await publish("u1", []);
    expect(calls[0]?.[0]).toBe("http://notify/action-items");
    expect(calls[0]?.[1]).toMatchObject({
      method: "PUT",
      headers: { "x-user-id": "u1" },
      body: JSON.stringify({ ownerService: "sync", items: [] }),
    });
  });
});
