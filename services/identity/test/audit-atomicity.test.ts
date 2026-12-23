import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createFeatureFlagStore } from "../src/feature-flags";
import { createIncidentStore } from "../src/incidents";
import { createApp, createMemoryStore } from "../src/index";
import { createSenderMapStore } from "../src/sender-map";

const ADMIN = { "x-user-role": "admin", "x-user-id": "admin-1" };
const BANK = { senderKey: "vcb", senderAddress: "a@vcb.example", dkimDomain: "vcb.example" };

function setup() {
  const store = createMemoryStore();
  const incidentStore = createIncidentStore();
  const senderMapStore = createSenderMapStore();
  const featureFlagStore = createFeatureFlagStore();
  const events: EventEnvelope[] = [];
  const add = incidentStore.addAudit;
  const audit = { down: false };
  incidentStore.addAudit = async (e) => {
    if (audit.down) throw new Error("audit unavailable");
    await add(e);
  };
  const app = createApp(loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    incidentStore,
    senderMapStore,
    featureFlagStore,
    publish: (e) => void events.push(e),
  });
  const call = (method: "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, headers: ADMIN, ...(payload ? { payload } : {}) });
  return { store, incidentStore, senderMapStore, featureFlagStore, events, audit, call };
}

describe("a change is not made when its audit write fails", () => {
  it("adds no allowlist address", async () => {
    const t = setup();
    t.audit.down = true;
    const res = await t.call("POST", "/admin/allowlist", { email: "a@example.org" });
    expect(res.statusCode).toBe(500);
    expect(await t.store.listAllowlist()).toEqual([]);
    expect(t.events).toEqual([]);
    // A retry once the audit log is back records the change.
    t.audit.down = false;
    expect((await t.call("POST", "/admin/allowlist", { email: "a@example.org" })).statusCode).toBe(
      201,
    );
    expect(await t.incidentStore.listAudit()).toMatchObject([{ action: "allowlist.added" }]);
  });

  it("removes no allowlist address and suspends nobody", async () => {
    const t = setup();
    await t.call("POST", "/admin/allowlist", { email: "a@example.org" });
    await t.store.saveUser({
      id: "u1",
      email: "a@example.org",
      state: "active",
      role: "user",
      locale: "vi",
      lastSeenAt: null,
      activatedEventAt: null,
    });
    t.events.length = 0;
    t.audit.down = true;
    const res = await t.call("DELETE", "/admin/allowlist/a%40example.org");
    expect(res.statusCode).toBe(500);
    expect(await t.store.findAllowlistEntry("a@example.org")).toBeDefined();
    expect((await t.store.findUserById("u1"))?.state).toBe("active");
    expect(t.events).toEqual([]);
  });

  it("saves no sender map entry", async () => {
    const t = setup();
    t.audit.down = true;
    expect((await t.call("PUT", "/admin/sender-map", BANK)).statusCode).toBe(500);
    expect(await t.senderMapStore.list()).toEqual([]);
    expect(t.events).toEqual([]);
  });

  it("removes no sender map entry", async () => {
    const t = setup();
    await t.call("PUT", "/admin/sender-map", BANK);
    t.events.length = 0;
    t.audit.down = true;
    expect((await t.call("DELETE", "/admin/sender-map/vcb")).statusCode).toBe(500);
    expect(await t.senderMapStore.list()).toEqual([BANK]);
    expect(t.events).toEqual([]);
  });

  it("switches no feature flag", async () => {
    const t = setup();
    t.audit.down = true;
    const res = await t.call("PUT", "/admin/feature-flags", {
      userId: "u1",
      flag: "sync",
      enabled: false,
    });
    expect(res.statusCode).toBe(500);
    expect(await t.featureFlagStore.get("u1", "sync")).toBeUndefined();
    expect(t.events).toEqual([]);
  });
});
