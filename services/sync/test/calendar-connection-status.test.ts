import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { CalendarStatusResponseSchema, type CalendarProvider } from "@my-wife/contracts";
import { CalendarCoordinator, createApp, type ProviderCalendar } from "../src";

const T0 = new Date("2026-12-16T03:00:00Z");
const noop: ProviderCalendar = {
  upsert: async () => {},
  remove: async () => {},
  reconcile: async () => {},
};

function setup(connected: CalendarProvider[], failApple = false) {
  const coordinator = new CalendarCoordinator({
    providers: {
      google: noop,
      apple: failApple
        ? {
            ...noop,
            reconcile: async () => {
              throw new Error("boom secret-token");
            },
          }
        : noop,
    },
    chosen: async () => ["google", "apple"],
    source: async () => [],
    content: async () => ({ blocks: true, routines: true, reminder_minutes: 10 }),
    autoIntervalMinutes: async () => 15,
    connected: async (_u, p) => connected.includes(p),
  });
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    calendar: { coordinator, now: () => T0 },
  });
  return { coordinator, app };
}

const get = (app: ReturnType<typeof setup>["app"]) =>
  app.inject({ method: "GET", url: "/sync/calendar/status", headers: { "x-user-id": "u1" } });

describe("GET /sync/calendar/status", () => {
  it("reports Apple not connected and Google connected with its last sync time", async () => {
    const { coordinator, app } = setup(["google"]);
    await coordinator.syncNow("u1", "google", T0);
    const res = await get(app);
    const body = CalendarStatusResponseSchema.parse(res.json());
    expect(body).toEqual({
      ok: true,
      data: {
        google: {
          connected: true,
          lastSyncedAt: T0.toISOString(),
          lastResult: "ok",
          accountLabel: null,
        },
        apple: { connected: false, lastSyncedAt: null, lastResult: null, accountLabel: null },
        nextAutoSyncAt: new Date(T0.getTime() + 15 * 60_000).toISOString(),
      },
    });
  });

  it("is connected with null sync fields before the first run", async () => {
    const { app } = setup(["google", "apple"]);
    const body = (await get(app)).json();
    expect(body.data.google).toEqual({
      connected: true,
      lastSyncedAt: null,
      lastResult: null,
      accountLabel: null,
    });
  });

  it("reports a failed run without any error text", async () => {
    const { coordinator, app } = setup(["google", "apple"], true);
    await coordinator.syncNow("u1", undefined, T0);
    const res = await get(app);
    expect(res.json().data.apple).toEqual({
      connected: true,
      lastSyncedAt: T0.toISOString(),
      lastResult: "failed",
      accountLabel: null,
    });
    expect(res.body).not.toContain("secret-token");
  });

  it("is 401 without a user", async () => {
    const { app } = setup([]);
    expect((await app.inject({ method: "GET", url: "/sync/calendar/status" })).statusCode).toBe(
      401,
    );
  });
});
