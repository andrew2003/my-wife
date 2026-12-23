import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb } from "@my-wife/service-kit";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/app";
import { createDrizzleStore, createPersistentStores } from "../src/drizzle-store";
import { migrate } from "../src/migrate";

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("drizzle store (PostgreSQL)", () => {
  const handle = createDb(url ?? "postgres://unused");
  const store = createDrizzleStore(handle.db);

  beforeAll(async () => {
    await handle.db.execute(sql.raw("DROP SCHEMA IF EXISTS identity CASCADE"));
    await migrate(handle.db);
  });
  afterAll(async () => {
    await handle.close();
  });

  it("applies migrations once", async () => {
    await expect(migrate(handle.db)).resolves.toEqual([]);
  });

  it("round-trips users and refuses a duplicate email", async () => {
    const user = {
      id: "u1",
      email: "a@x.com",
      state: "active" as const,
      role: "user" as const,
      locale: "vi" as const,
      lastSeenAt: null,
      activatedEventAt: null,
      allowedEventAt: null,
    };
    expect(await store.insertUser(user)).toBe(true);
    expect(await store.insertUser({ ...user, id: "u2" })).toBe(false);
    expect(await store.findUserByEmail("a@x.com")).toEqual(user);
    expect(await store.countUsers()).toBe(1);
    const marked = { ...user, activatedEventAt: "2026-01-01T00:00:00.000Z" };
    await store.saveUser(marked);
    expect(await store.findUserById("u1")).toEqual(marked);
  });

  it("round-trips allowlist entries, counts them and removes one", async () => {
    const entry = {
      email: "b@example.org",
      addedBy: "admin-1",
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(await store.insertAllowlistEntry(entry)).toBe(true);
    expect(await store.insertAllowlistEntry({ ...entry, addedBy: "other" })).toBe(false);
    expect(await store.findAllowlistEntry("b@example.org")).toEqual(entry);
    expect(await store.listAllowlist()).toEqual([entry]);
    expect(await store.countAllowlist()).toBe(1);
    expect(await store.deleteAllowlistEntry("b@example.org")).toBe(true);
    expect(await store.deleteAllowlistEntry("b@example.org")).toBe(false);
    expect(await store.countAllowlist()).toBe(0);
  });

  it("stores an admin setting for the platform, readable by every user", async () => {
    const app = createApp(loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" }), {
      store,
    });
    const put = await app.inject({
      method: "PUT",
      url: "/settings",
      headers: { "x-user-id": "admin-1", "x-user-role": "admin", "x-session-fresh": "true" },
      payload: { key: "evidence.retention_days", value: 7 },
    });
    expect(put.statusCode).toBe(200);
    const res = await app.inject({
      method: "GET",
      url: "/settings",
      headers: { "x-user-id": "someone-else" },
    });
    expect(res.json().data.values["evidence.retention_days"]).toBe(7);
    // The audit record is stored with the value, so another process reads it too.
    const restarted = createApp(
      loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" }),
      { store: createDrizzleStore(handle.db) },
    );
    const audit = await restarted.inject({
      method: "GET",
      url: "/admin/audit",
      headers: { "x-user-id": "admin-1", "x-user-role": "admin" },
    });
    expect(audit.json().data.entries).toMatchObject([
      { actorId: "admin-1", action: "setting.changed", targetId: "evidence.retention_days" },
    ]);
    await restarted.close();
    await app.close();
  });

  it("no longer has the invitation and login token tables", async () => {
    const res = await handle.db.execute<{ table_name: string }>(
      sql.raw(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'identity' AND table_name IN ('invitations', 'login_tokens')",
      ),
    );
    expect(res.rows).toEqual([]);
  });

  it("commits an admin change and its audit entry together", async () => {
    const all = createPersistentStores(handle.db);
    const audit = (id: string) => {
      const entry = {
        id,
        actorId: "admin-1",
        action: "test.atomic",
        targetId: "t",
        before: null,
        after: null,
        at: "2026-01-01T00:00:00.000Z",
      };
      return { entry, write: () => all.incidentStore.addAudit(entry) };
    };
    await all.incidentStore.addAudit(audit("taken").entry);
    const listed = { email: "c@example.org", addedBy: "a", addedAt: "2026-01-01T00:00:00.000Z" };
    const bank = { senderKey: "acb", senderAddress: "a@acb.example", dkimDomain: "acb.example" };

    // A taken id makes every audit insert fail, so no change may remain.
    await expect(all.store.insertAllowlistEntry(listed, audit("taken"))).rejects.toThrow();
    expect(await all.store.findAllowlistEntry(listed.email)).toBeUndefined();
    await expect(all.senderMapStore.save(bank, audit("taken"))).rejects.toThrow();
    expect(await all.senderMapStore.find("acb")).toBeUndefined();
    await expect(
      all.featureFlagStore.set("u-atomic", "sync", false, audit("taken")),
    ).rejects.toThrow();
    expect(await all.featureFlagStore.get("u-atomic", "sync")).toBeUndefined();

    expect(await all.store.insertAllowlistEntry(listed, audit("c1"))).toBe(true);
    expect(await all.store.insertAllowlistEntry(listed, audit("c2"))).toBe(false);
    await all.senderMapStore.save(bank, audit("c3"));
    await all.featureFlagStore.set("u-atomic", "sync", false, audit("c4"));
    await expect(all.store.deleteAllowlistEntry(listed.email, audit("taken"))).rejects.toThrow();
    expect(await all.store.findAllowlistEntry(listed.email)).toBeDefined();
    await expect(all.senderMapStore.remove("acb", audit("taken"))).rejects.toThrow();
    expect(await all.senderMapStore.find("acb")).toEqual(bank);
    expect(await all.store.deleteAllowlistEntry(listed.email, audit("c5"))).toBe(true);
    await all.senderMapStore.remove("acb", audit("c6"));

    const written = (await all.incidentStore.listAudit()).filter((e) => e.action === "test.atomic");
    expect(written.map((e) => e.id)).toEqual(["taken", "c1", "c3", "c4", "c5", "c6"]);
    expect(await all.featureFlagStore.get("u-atomic", "sync")).toBe(false);
  });

  it("prunes only audit entries older than the given instant", async () => {
    const all = createPersistentStores(handle.db);
    const cutoff = new Date("2001-01-01T00:00:00.000Z");
    const older = "2000-12-31T23:59:59.999Z";
    const entry = (id: string, at: string) => ({
      id,
      actorId: "admin-1",
      action: "test.prune",
      targetId: "t",
      before: null,
      after: null,
      at,
    });
    const setting = (id: string, userId: string, at: string) => ({
      id,
      userId,
      actorId: userId,
      key: "k",
      before: 1,
      after: 2,
      at,
    });
    await all.incidentStore.addAudit(entry("p-old", older));
    await all.incidentStore.addAudit(entry("p-edge", cutoff.toISOString()));
    await all.store.saveSetting("platform", "k", 2, setting("ps-old", "platform", older));
    await all.store.saveSetting(
      "platform",
      "k",
      2,
      setting("ps-edge", "platform", cutoff.toISOString()),
    );
    await all.store.saveSetting("u-prune", "k", 2, setting("us-old", "u-prune", older));

    expect(await all.incidentStore.pruneAudit(cutoff)).toBe(1);
    expect(await all.store.pruneSettingAudit("platform", cutoff)).toBe(1);

    const left = (await all.incidentStore.listAudit()).filter((e) => e.action === "test.prune");
    expect(left.map((e) => e.id)).toEqual(["p-edge"]);
    const platform = (await all.store.listSettingAudit("platform")).map((e) => e.id);
    expect(platform).toContain("ps-edge");
    expect(platform).not.toContain("ps-old");
    expect((await all.store.listSettingAudit("u-prune")).map((e) => e.id)).toEqual(["us-old"]);
  });

  it("round-trips and revokes sessions", async () => {
    const s = {
      id: "s1",
      userId: "u1",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-31T00:00:00.000Z",
      revokedAt: null,
    };
    await store.saveSession(s);
    expect(await store.findSession("s1")).toEqual(s);
    await store.revokeSession("s1", "2026-01-02T00:00:00.000Z");
    expect((await store.listSessions("u1"))[0]!.revokedAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("creates the onboarding_steps table with the 0002 migration", async () => {
    const res = await handle.db.execute<{ name: string }>(
      sql.raw('SELECT "name" FROM "identity"."schema_migrations" ORDER BY "name"'),
    );
    expect(res.rows.map((r) => r.name)).toContain("0002_onboarding_steps.sql");
  });

  it("round-trips onboarding steps; a re-save only records the event time", async () => {
    expect(await store.findOnboardingStep("u1", "qa_templates")).toBeUndefined();
    const rec = {
      userId: "u1",
      step: "qa_templates",
      skipped: true,
      completedAt: "2026-01-01T00:00:00.000Z",
      eventAt: null,
    };
    await store.saveOnboardingStep(rec);
    expect(await store.findOnboardingStep("u1", "qa_templates")).toEqual(rec);
    // First submission wins: a conflicting save keeps skipped and completedAt.
    await store.saveOnboardingStep({
      ...rec,
      skipped: false,
      completedAt: "2026-02-01T00:00:00.000Z",
      eventAt: "2026-01-01T00:00:05.000Z",
    });
    expect(await store.findOnboardingStep("u1", "qa_templates")).toEqual({
      ...rec,
      eventAt: "2026-01-01T00:00:05.000Z",
    });
    expect(await store.findOnboardingStep("u2", "qa_templates")).toBeUndefined();
  });

  it("reads a text setting that looks like JSON back as the same text", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const change = (key: string, value: string) => ({
      key,
      value,
      audit: {
        id: randomUUID(),
        userId: "u-text",
        actorId: "u-text",
        key,
        before: "",
        after: value,
        at,
      },
    });
    await store.saveSettings("u-text", [
      change("budget.fixed_costs_note", "123"),
      change("budget.first_account_bank", "true"),
    ]);
    expect(await store.getSettingOverrides("u-text")).toEqual({
      "budget.fixed_costs_note": "123",
      "budget.first_account_bank": "true",
    });
    const audit = await store.listSettingAudit("u-text");
    expect(audit.map((a) => a.after).sort()).toEqual(["123", "true"]);
  });

  it("saves several settings with their audit entries in one transaction", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const entry = (key: string, after: unknown) => ({
      id: `a-${key}`,
      userId: "u9",
      actorId: "u9",
      key,
      before: null,
      after,
      at,
    });
    await store.saveSettings("u9", [
      { key: "routine.wake.time", value: "06:30", audit: entry("routine.wake.time", "06:30") },
      { key: "budget.cycle_weeks", value: 6, audit: entry("budget.cycle_weeks", 6) },
    ]);
    expect(await store.getSettingOverrides("u9")).toEqual({
      "routine.wake.time": "06:30",
      "budget.cycle_weeks": 6,
    });
    // A failing audit insert (duplicate id) rolls back every setting of the batch.
    await expect(
      store.saveSettings("u8", [
        { key: "routine.wake.time", value: "07:00", audit: { ...entry("x", 1), userId: "u8" } },
        { key: "budget.cycle_weeks", value: 5, audit: { ...entry("x", 1), userId: "u8" } },
      ]),
    ).rejects.toThrow();
    expect(await store.getSettingOverrides("u8")).toEqual({});
  });

  /** One service process: a fresh pool and app over the same database, wired as main.ts does. */
  async function start() {
    const database = createDb(url!);
    const stores = createPersistentStores(database.db);
    const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32) }), stores);
    const call = async (
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      userId: string,
      payload?: object,
      role?: "admin",
    ) => {
      const res = await app.inject({
        method,
        url: path,
        headers: {
          "x-user-id": userId,
          ...(role ? { "x-user-role": role, "x-session-fresh": "true" } : {}),
        },
        ...(payload ? { payload } : {}),
      });
      return res.json().data;
    };
    const cameraDone = async (userId: string) =>
      (await call("GET", "/onboarding/checklist", userId)).items.find(
        (i: { step: string }) => i.step === "notifications_camera_install",
      ).status === "done";
    const stop = async () => void (await app.close(), await database.close());
    return { call, cameraDone, stop, consents: stores.consentStore };
  }

  const grant = (service: Awaited<ReturnType<typeof start>>, userId: string) =>
    service.call("POST", "/consents", userId, { kind: "camera", textVersion: 1 });

  it("still reports a granted consent after a restart", async () => {
    const first = await start();
    const granted = await grant(first, "c1");
    await first.stop();

    const second = await start();
    expect((await second.call("GET", "/consents", "c1")).consents).toEqual([granted.consent]);
    expect(await second.call("GET", "/consents/camera/check", "c1")).toMatchObject({
      granted: true,
      textVersion: 1,
    });
    expect(await second.cameraDone("c1")).toBe(true);
    // Another user sees nothing.
    expect((await second.call("GET", "/consents", "c2")).consents).toEqual([]);
    expect((await second.call("GET", "/consents/audit", "c2")).audit).toEqual([]);
    expect(await second.cameraDone("c2")).toBe(false);
    await second.stop();
  });

  it("keeps a revoked consent revoked after a restart, with its audit trail", async () => {
    const first = await start();
    await grant(first, "c3");
    await first.call("DELETE", "/consents/camera", "c3");
    await first.stop();

    const second = await start();
    expect(await second.call("GET", "/consents/camera/check", "c3")).toMatchObject({
      granted: false,
      reason: "revoked",
    });
    expect(await second.cameraDone("c3")).toBe(false);
    const [consent] = (await second.call("GET", "/consents", "c3")).consents;
    expect(consent.revokedAt).toEqual(expect.any(String));
    const { audit } = await second.call("GET", "/consents/audit", "c3");
    expect(audit.map((a: { action: string }) => a.action)).toEqual(["granted", "revoked"]);
    await second.stop();
  });

  it("removes only that user's consents and audit trail on account deletion", async () => {
    const service = await start();
    await grant(service, "c4");
    await grant(service, "c5");
    await service.consents.deleteAll("c4");
    expect(await service.consents.list("c4")).toEqual([]);
    expect(await service.consents.listAudit("c4")).toEqual([]);
    expect(await service.consents.list("c5")).toHaveLength(1);
    expect(await service.consents.listAudit("c5")).toHaveLength(1);
    await service.stop();
  });

  type Service = Awaited<ReturnType<typeof start>>;
  const bank = (senderKey: string, domain = `${senderKey}.example`) => ({
    senderKey,
    senderAddress: `alert@${domain}`,
    dkimDomain: domain,
  });
  const putSender = (service: Service, entry: ReturnType<typeof bank>) =>
    service.call("PUT", "/admin/sender-map", "admin-1", entry, "admin");
  const senders = async (service: Service) =>
    (await service.call("GET", "/sender-map", "c1")).entries;

  it("still has a sender map entry after a restart, with its latest values", async () => {
    const first = await start();
    await putSender(first, bank("bank-a"));
    await putSender(first, bank("bank-b"));
    await putSender(first, bank("bank-a", "mail.bank-a.example"));
    await first.stop();

    const second = await start();
    expect(await senders(second)).toEqual([bank("bank-a", "mail.bank-a.example"), bank("bank-b")]);
    await second.stop();
  });

  it("does not bring a removed sender back after a restart", async () => {
    const first = await start();
    await putSender(first, bank("bank-c"));
    await putSender(first, bank("bank-d"));
    await first.call("DELETE", "/admin/sender-map/bank-c", "admin-1", undefined, "admin");
    await first.stop();

    const second = await start();
    const keys = (await senders(second)).map((e: { senderKey: string }) => e.senderKey);
    expect(keys).toContain("bank-d");
    expect(keys).not.toContain("bank-c");
    await second.stop();
  });

  const asAdmin = (
    service: Service,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    payload?: object,
  ) => service.call(method, path, "admin-1", payload, "admin");
  type Entry = { action: string; targetId: string; before: unknown; after: unknown };
  const auditOf = async (service: Service, action: string): Promise<Entry[]> =>
    (await asAdmin(service, "GET", `/admin/audit?action=${action}`)).entries;
  const window = {
    startsAt: "2026-02-01T14:00:00.000Z",
    endsAt: null,
    scope: "all" as string | string[],
    reason: "Bank outage",
  };

  it("still lists recorded admin actions after a restart", async () => {
    const first = await start();
    await asAdmin(first, "POST", "/admin/allowlist", { email: "kept@example.org" });
    await asAdmin(first, "DELETE", "/admin/allowlist/kept%40example.org");
    await putSender(first, bank("bank-audit"));
    const before = (await asAdmin(first, "GET", "/admin/audit?limit=500")).entries;
    await first.stop();

    const second = await start();
    const after = (await asAdmin(second, "GET", "/admin/audit?limit=500")).entries;
    expect(after).toEqual(before);
    expect(after.map((e: Entry) => e.action)).toEqual(
      expect.arrayContaining(["allowlist.added", "allowlist.removed", "sender_map.saved"]),
    );
    await second.stop();
  });

  it("keeps incidents, their latest state and their audit trail after a restart", async () => {
    const first = await start();
    const open = (await asAdmin(first, "POST", "/admin/incidents", window)).incident;
    const scoped = (await asAdmin(first, "POST", "/admin/incidents", { ...window, scope: ["c1"] }))
      .incident;
    await asAdmin(first, "POST", `/admin/incidents/${open.id}/end`, {
      endsAt: "2026-02-01T15:00:00.000Z",
    });
    await first.stop();

    const second = await start();
    expect((await asAdmin(second, "GET", "/admin/incidents")).incidents).toEqual([
      { ...open, state: "ended", endsAt: "2026-02-01T15:00:00.000Z" },
      scoped,
    ]);
    expect((await second.call("GET", `/incidents/${scoped.id}`, "c1")).incident).toEqual(scoped);
    const trail = await auditOf(second, "incident");
    // Newest first.
    expect(trail.map((e) => [e.action, e.targetId])).toEqual([
      ["incident.ended", open.id],
      ["incident.declared", scoped.id],
      ["incident.declared", open.id],
    ]);
    expect(trail[0]).toMatchObject({
      before: { state: "active", endsAt: null, scope: "all" },
      after: { state: "ended", endsAt: "2026-02-01T15:00:00.000Z" },
    });
    await second.stop();
  });

  it("keeps feature flags after a restart, only for their user", async () => {
    const put = (service: Service, flag: string, enabled: boolean) =>
      asAdmin(service, "PUT", "/admin/feature-flags", { userId: "f1", flag, enabled });
    const first = await start();
    await put(first, "sync", false);
    await put(first, "wake_photo", false);
    await put(first, "wake_photo", true);
    await first.stop();

    const second = await start();
    expect((await second.call("GET", "/feature-flags", "f1")).flags).toMatchObject({
      sync: false,
      wake_photo: true,
    });
    expect((await second.call("GET", "/feature-flags", "f2")).flags).toMatchObject({ sync: true });
    expect((await auditOf(second, "feature_flag"))[0]).toMatchObject({
      targetId: "f1",
      before: { flag: "wake_photo", enabled: false },
      after: { flag: "wake_photo", enabled: true },
    });
    await second.stop();
  });

  it("carries the setting key and value in a setting.changed entry", async () => {
    const first = await start();
    const put = (value: number) =>
      first.call("PUT", "/settings", "admin-1", { key: "evidence.max_file_mb", value }, "admin");
    await put(3);
    await put(4);
    await first.stop();

    const second = await start();
    const changes = (await auditOf(second, "setting.changed")).filter(
      (e) => e.targetId === "evidence.max_file_mb",
    );
    expect(changes[0]).toMatchObject({
      before: { key: "evidence.max_file_mb", value: 3 },
      after: { key: "evidence.max_file_mb", value: 4 },
    });
    await second.stop();
  });

  it("enforces identity's own admin settings in a process started after the change", async () => {
    const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" });
    const admin = { "x-user-id": "admin-1", "x-user-role": "admin", "x-session-fresh": "true" };
    const first = createApp(config, { ...createPersistentStores(handle.db) });
    for (const [key, value] of [
      ["identity.max_users", 1],
      ["identity.session_ttl_days", 2],
      ["admin.fresh_session_minutes", 5],
    ] as const) {
      const put = await first.inject({
        method: "PUT",
        url: "/settings",
        headers: admin,
        payload: { key, value },
      });
      expect(put.statusCode).toBe(200);
    }
    await first.close();

    let at = new Date("2026-01-01T00:00:00.000Z");
    const app = createApp(config, {
      ...createPersistentStores(handle.db),
      now: () => at,
      bootstrapAdminEmail: "root@x.com",
      googleVerifier: async (email) => ({ email }),
    });
    const signedIn = await app.inject({
      method: "POST",
      url: "/auth/google",
      payload: { idToken: "root@x.com" },
    });
    expect(signedIn.json().data.expiresAt).toBe("2026-01-03T00:00:00.000Z");
    // The first admin's entry already fills the list.
    const added = await app.inject({
      method: "POST",
      url: "/admin/allowlist",
      headers: admin,
      payload: { email: "d@example.org" },
    });
    expect(added.json().error.code).toBe("identity.user_limit_reached");
    at = new Date("2026-01-01T00:06:00.000Z");
    const verified = await app.inject({
      method: "POST",
      url: "/sessions/verify",
      payload: { token: signedIn.json().data.sessionToken },
    });
    expect(verified.json().data.fresh).toBe(false);
    await app.close();
  });
});
