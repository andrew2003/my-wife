import { describe, expect, it } from "vitest";
import {
  createCalendarConnection,
  createDemoCalendar,
  InMemoryAppleCredentialStore,
  InMemoryLinkStore,
  seedDemoCalendar,
  type LinkRecord,
} from "../src";

const T0 = new Date("2026-12-16T03:00:00Z");
const link = (over: Partial<LinkRecord>): LinkRecord => ({
  userId: "u1",
  target: "calendar",
  state: "ready",
  pendingState: null,
  refreshTokenEnc: null,
  lastSyncedAt: null,
  maskTitles: false,
  ...over,
});

describe("createCalendarConnection", () => {
  it("reports Google by its calendar link state", async () => {
    const links = new InMemoryLinkStore();
    const connected = createCalendarConnection({ links });
    expect(await connected("u1", "google")).toBe(false);
    for (const [state, want] of [
      ["ready", true],
      ["syncing", true],
      ["linking", false],
      ["error", false],
      ["revoked", false],
      ["unlinked", false],
    ] as const) {
      await links.put(link({ state }));
      expect(await connected("u1", "google")).toBe(want);
    }
  });

  it("ignores the sheets link and other users", async () => {
    const links = new InMemoryLinkStore();
    await links.put(link({ target: "sheets" }));
    await links.put(link({ userId: "u2" }));
    expect(await createCalendarConnection({ links })("u1", "google")).toBe(false);
  });

  it("reports Apple by stored credentials", async () => {
    const apple = new InMemoryAppleCredentialStore("s".repeat(32));
    const connected = createCalendarConnection({ links: new InMemoryLinkStore(), apple });
    expect(await connected("u1", "apple")).toBe(false);
    await apple.save("u1", { appleId: "a@b.c", appPassword: "pw", calendarUrl: "https://x/" });
    expect(await connected("u1", "apple")).toBe(true);
    expect(await connected("u2", "apple")).toBe(false);
  });

  it("reports Apple not connected without a credential store", async () => {
    expect(await createCalendarConnection({ links: new InMemoryLinkStore() })("u1", "apple")).toBe(
      false,
    );
  });
});

describe("seedDemoCalendar", () => {
  it("records the Google sync 34 minutes before the demo clock", async () => {
    const links = new InMemoryLinkStore();
    const coordinator = createDemoCalendar({ links });
    const demoNow = new Date("2026-11-28T02:35:00Z");
    await seedDemoCalendar({ links, coordinator, userId: "u1", now: demoNow });
    const status = await coordinator.connectionStatus("u1");
    expect(status.google).toEqual({
      connected: true,
      lastSyncedAt: "2026-11-28T02:01:00.000Z",
      lastResult: "ok",
      accountLabel: null,
    });
    expect(status.apple).toEqual({
      connected: false,
      lastSyncedAt: null,
      lastResult: null,
      accountLabel: null,
    });
    expect(links.dump()[0]?.lastSyncedAt).toBe("2026-11-28T02:01:00.000Z");
  });

  it("connects Google with a sync before the given time and leaves Apple out", async () => {
    const links = new InMemoryLinkStore();
    const coordinator = createDemoCalendar({ links });
    await seedDemoCalendar({ links, coordinator, userId: "u1", now: T0 });
    expect(await coordinator.connectionStatus("u1")).toEqual({
      google: {
        connected: true,
        lastSyncedAt: new Date(T0.getTime() - 34 * 60_000).toISOString(),
        lastResult: "ok",
        accountLabel: null,
      },
      apple: { connected: false, lastSyncedAt: null, lastResult: null, accountLabel: null },
    });
  });

  it("is idempotent and writes no token material", async () => {
    const links = new InMemoryLinkStore();
    const coordinator = createDemoCalendar({ links });
    await seedDemoCalendar({ links, coordinator, userId: "u1", now: T0 });
    await seedDemoCalendar({ links, coordinator, userId: "u1", now: T0 });
    expect(links.dump()).toHaveLength(1);
    expect(links.dump()[0]?.refreshTokenEnc).toBeNull();
  });

  it("an unseeded user is not connected", async () => {
    const links = new InMemoryLinkStore();
    const coordinator = createDemoCalendar({ links });
    await seedDemoCalendar({ links, coordinator, userId: "u1", now: T0 });
    expect((await coordinator.connectionStatus("u2")).google.connected).toBe(false);
  });
});
