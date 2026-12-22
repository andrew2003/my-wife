import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { CalendarStatusResponseSchema } from "@my-wife/contracts";
import { createDemoCalendar, InMemoryLinkStore, seedDemoCalendar } from "@my-wife/sync";
import { DEMO_USER_ID } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-12-16T03:00:00Z");
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

const status = async (r: Runner, user: string) => {
  const res = await fetch(`${r.urls.sync}/sync/calendar/status`, {
    headers: { "x-user-id": user },
  });
  expect(res.status).toBe(200);
  const body = CalendarStatusResponseSchema.parse(await res.json());
  if (!body.ok) throw new Error("status route answered an error");
  return body;
};

describe("sync calendar in the dev runner", () => {
  it("mounts the calendar status route and reports nothing connected by default", async () => {
    runner = await startAll(config, { ephemeralPorts: true });
    expect((await status(runner, "someone")).data).toEqual({
      google: { connected: false, lastSyncedAt: null, lastResult: null, accountLabel: null },
      apple: { connected: false, lastSyncedAt: null, lastResult: null, accountLabel: null },
      nextAutoSyncAt: null,
    });
  });

  it("reports the demo seed: Google connected with a recent sync, Apple not", async () => {
    const links = new InMemoryLinkStore();
    const coordinator = createDemoCalendar({ links });
    await seedDemoCalendar({ links, coordinator, userId: DEMO_USER_ID, now: NOW });
    runner = await startAll(config, { ephemeralPorts: true, sync: { links, coordinator } });
    expect((await status(runner, DEMO_USER_ID)).data).toEqual({
      google: {
        connected: true,
        lastSyncedAt: new Date(NOW.getTime() - 34 * 60_000).toISOString(),
        lastResult: "ok",
        accountLabel: null,
      },
      apple: { connected: false, lastSyncedAt: null, lastResult: null, accountLabel: null },
      nextAutoSyncAt: new Date(NOW.getTime() - 19 * 60_000).toISOString(),
    });
    expect((await status(runner, "someone-else")).data.google.connected).toBe(false);
  });
});
