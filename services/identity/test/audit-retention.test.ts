import { afterEach, describe, expect, it, vi } from "vitest";
import { pruneAuditLog, startAuditRetention } from "../src/audit-retention";
import { createIncidentStore, type AuditEntry } from "../src/incidents";
import { createMemoryStore, PLATFORM_SETTINGS_ID } from "../src/store";

const NOW = new Date("2026-12-24T00:00:00.000Z");
const DAY = 86_400_000;
const daysAgo = (days: number, extraMs = 0) =>
  new Date(NOW.getTime() - days * DAY - extraMs).toISOString();

const entry = (id: string, at: string): AuditEntry => ({
  id,
  actorId: "admin-1",
  action: "allowlist.added",
  targetId: "t",
  before: null,
  after: null,
  at,
});

async function setup(retentionDays?: number) {
  const store = createMemoryStore();
  const incidentStore = createIncidentStore();
  const settingEntry = (id: string, userId: string, at: string) => ({
    id,
    userId,
    actorId: "admin-1",
    key: "identity.max_users",
    before: 1,
    after: 2,
    at,
  });
  if (retentionDays !== undefined)
    await store.saveSetting(
      PLATFORM_SETTINGS_ID,
      "admin.audit_retention_days",
      retentionDays,
      settingEntry("s-new", PLATFORM_SETTINGS_ID, NOW.toISOString()),
    );
  return { store, incidentStore, settingEntry };
}

const ids = (entries: { id: string }[]) => entries.map((e) => e.id);

describe("pruneAuditLog", () => {
  it.each([
    ["the default of 730 days", undefined, 730],
    ["the admin's setting", 30, 30],
  ])("keeps what is not older than %s", async (_n, configured, days) => {
    const { store, incidentStore } = await setup(configured);
    await incidentStore.addAudit(entry("older", daysAgo(days, 1)));
    await incidentStore.addAudit(entry("edge", daysAgo(days)));
    await incidentStore.addAudit(entry("fresh", daysAgo(1)));
    await expect(pruneAuditLog({ store, incidentStore }, NOW)).resolves.toBe(1);
    expect(ids(await incidentStore.listAudit())).toEqual(["edge", "fresh"]);
  });

  it("prunes old platform setting changes, not a user's own setting history", async () => {
    const { store, incidentStore, settingEntry } = await setup(30);
    const old = daysAgo(31);
    await store.saveSetting(
      PLATFORM_SETTINGS_ID,
      "identity.max_users",
      2,
      settingEntry("s-old", PLATFORM_SETTINGS_ID, old),
    );
    await store.saveSetting("u1", "routine.wake.time", "06:00", settingEntry("u-old", "u1", old));
    await expect(pruneAuditLog({ store, incidentStore }, NOW)).resolves.toBe(1);
    expect(ids(await store.listSettingAudit(PLATFORM_SETTINGS_ID))).toEqual(["s-new"]);
    expect(ids(await store.listSettingAudit("u1"))).toEqual(["u-old"]);
  });

  it("deletes nothing when the retention reaches back beyond any possible date", async () => {
    const { store, incidentStore } = await setup(Number.MAX_SAFE_INTEGER);
    await incidentStore.addAudit(entry("ancient", "2000-01-01T00:00:00.000Z"));
    await expect(pruneAuditLog({ store, incidentStore }, NOW)).resolves.toBe(0);
  });
});

describe("startAuditRetention", () => {
  afterEach(() => vi.useRealTimers());

  it("prunes at start and at every tick until stopped", async () => {
    vi.useFakeTimers();
    const { store, incidentStore } = await setup(30);
    let now = NOW;
    await incidentStore.addAudit(entry("old", daysAgo(31)));
    await incidentStore.addAudit(entry("later", daysAgo(29)));
    await incidentStore.addAudit(entry("last", daysAgo(27)));
    const stop = startAuditRetention({ store, incidentStore }, 1000, () => now, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(ids(await incidentStore.listAudit())).toEqual(["later", "last"]);
    now = new Date(NOW.getTime() + 2 * DAY);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ids(await incidentStore.listAudit())).toEqual(["last"]);
    stop();
    now = new Date(NOW.getTime() + 10 * DAY);
    await vi.advanceTimersByTimeAsync(5000);
    expect(ids(await incidentStore.listAudit())).toEqual(["last"]);
  });

  it("reports a failure and tries again at the next tick", async () => {
    vi.useFakeTimers();
    const { store, incidentStore } = await setup(30);
    const prune = vi
      .spyOn(incidentStore, "pruneAudit")
      .mockRejectedValueOnce(new Error("database down"));
    const onError = vi.fn();
    const stop = startAuditRetention({ store, incidentStore }, 1000, () => NOW, onError);
    await vi.advanceTimersByTimeAsync(1000);
    stop();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(prune).toHaveBeenCalledTimes(2);
  });
});
