import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  GetSettingsResponseSchema,
  SETTINGS,
  SETTING_KEYS,
  UpdateSettingResponseSchema,
  parseEvent,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp, createMemoryStore } from "../src/index";

const NOW = new Date("2026-01-01T00:00:00Z");
const USER = { "x-user-id": "u1" };

function setup(failPublish = false) {
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" });
  const events: EventEnvelope[] = [];
  const store = createMemoryStore();
  const app = createApp(config, {
    store,
    now: () => NOW,
    publish: (e) => {
      if (failPublish) throw new Error("nats down");
      events.push(e);
    },
  });
  return { app, store, events };
}

type App = ReturnType<typeof setup>["app"];

const get = (app: App, headers: Record<string, string> = USER) =>
  app.inject({ method: "GET", url: "/settings", headers });
const put = (app: App, key: string, value: unknown) =>
  app.inject({ method: "PUT", url: "/settings", headers: USER, payload: { key, value } });

describe("user settings", () => {
  it("returns every registry default for a new user", async () => {
    const { app } = setup();
    const res = await get(app);
    expect(res.statusCode).toBe(200);
    expect(GetSettingsResponseSchema.safeParse(res.json()).success).toBe(true);
    const values = res.json().data.values as Record<string, unknown>;
    expect(Object.keys(values).sort()).toEqual([...SETTING_KEYS].sort());
    for (const key of SETTING_KEYS) {
      expect(values[key]).toEqual(SETTINGS[key].default);
    }
  });

  it("requires a verified user id", async () => {
    const { app } = setup();
    expect((await get(app, {})).statusCode).toBe(401);
  });

  it("saves a change, emits user.updated and returns the new value next read", async () => {
    const { app, events } = setup();
    const res = await put(app, "budget.cycle_weeks", 6);
    expect(res.statusCode).toBe(200);
    expect(UpdateSettingResponseSchema.safeParse(res.json()).success).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "user.updated",
      userId: "u1",
      payload: { changedKeys: ["budget.cycle_weeks"] },
    });
    expect(parseEvent(events[0]).success).toBe(true);
    const next = (await get(app)).json().data.values;
    expect(next["budget.cycle_weeks"]).toBe(6);
    expect(next["budget.tolerance_percent"]).toBe(SETTINGS["budget.tolerance_percent"].default);
  });

  it("keeps settings separate per user", async () => {
    const { app } = setup();
    await put(app, "budget.cycle_weeks", 6);
    const other = await get(app, { "x-user-id": "u2" });
    expect(other.json().data.values["budget.cycle_weeks"]).toBe(4);
  });

  it("rejects unknown keys and invalid values without emitting", async () => {
    const { app, events } = setup();
    expect((await put(app, "nope.key", 1)).statusCode).toBe(400);
    expect((await put(app, "budget.cycle_weeks", -2)).statusCode).toBe(400);
    expect(events).toHaveLength(0);
  });

  it("refuses admin-scope keys for a non-admin with 403, no write, no event", async () => {
    const { app, store, events } = setup();
    expect(SETTINGS["identity.max_users"].scope).toBe("admin");
    const res = await put(app, "identity.max_users", 50);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ ok: false, error: { code: "identity.forbidden" } });
    expect(events).toHaveLength(0);
    expect(await store.getSettingOverrides("u1")).toEqual({});
    expect(await store.listSettingAudit("u1")).toEqual([]);
  });

  it("lets an admin change an admin-scope key", async () => {
    const { app, events } = setup();
    const res = await app.inject({
      method: "PUT",
      url: "/settings",
      headers: { ...USER, "x-user-role": "admin", "x-session-fresh": "true" },
      payload: { key: "identity.max_users", value: 50 },
    });
    expect(res.statusCode).toBe(200);
    expect(events).toHaveLength(1);
  });

  it("does not emit when the value is unchanged", async () => {
    const { app, events } = setup();
    await put(app, "budget.cycle_weeks", 4);
    expect(events).toHaveLength(0);
  });

  it("writes an audit entry and keeps the saved value when publishing fails", async () => {
    const { app, store } = setup(true);
    const res = await put(app, "budget.cycle_weeks", 6);
    expect(res.statusCode).toBe(200);
    expect((await get(app)).json().data.values["budget.cycle_weeks"]).toBe(6);
    const audit = await store.listSettingAudit("u1");
    expect(audit).toEqual([
      expect.objectContaining({
        key: "budget.cycle_weeks",
        before: 4,
        after: 6,
        actorId: "u1",
        at: NOW.toISOString(),
      }),
    ]);
  });
});

describe("admin settings are platform-wide", () => {
  const ADMIN = { "x-user-id": "admin1", "x-user-role": "admin", "x-session-fresh": "true" };
  const putAs = (app: App, headers: Record<string, string>, key: string, value: unknown) =>
    app.inject({ method: "PUT", url: "/settings", headers, payload: { key, value } });
  const valueFor = async (app: App, userId: string, key: string) =>
    (await get(app, { "x-user-id": userId })).json().data.values[key] as unknown;

  it.each([
    ["evidence.retention_days", 7],
    ["evidence.max_file_mb", 3],
  ])("an admin change of %s applies to every user", async (key, value) => {
    const { app } = setup();
    expect((await putAs(app, ADMIN, key, value)).statusCode).toBe(200);
    expect(await valueFor(app, "u1", key)).toBe(value);
    expect(await valueFor(app, "admin1", key)).toBe(value);
  });

  // A value stored before the upper bound existed must not be shown (ADR 0163).
  it.each([
    { stored: 20, served: SETTINGS["evidence.max_file_mb"].default },
    { stored: 11, served: SETTINGS["evidence.max_file_mb"].default },
    { stored: 10, served: 10 },
    { stored: 3, served: 3 },
  ])("serves a stored evidence.max_file_mb of $stored as $served", async ({ stored, served }) => {
    const { app, store } = setup();
    await store.saveSetting("platform", "evidence.max_file_mb", stored, {
      id: "a1",
      userId: "platform",
      actorId: "admin1",
      key: "evidence.max_file_mb",
      before: SETTINGS["evidence.max_file_mb"].default,
      after: stored,
      at: NOW.toISOString(),
    });
    expect(await valueFor(app, "u1", "evidence.max_file_mb")).toBe(served);
    expect(await valueFor(app, "admin1", "evidence.max_file_mb")).toBe(served);
  });

  it("lets another admin change it again, with an audit record naming the actor", async () => {
    const { app, store } = setup();
    await putAs(app, ADMIN, "evidence.retention_days", 7);
    await putAs(app, { ...ADMIN, "x-user-id": "admin2" }, "evidence.retention_days", 9);
    expect(await valueFor(app, "u1", "evidence.retention_days")).toBe(9);
    const audit = await store.listSettingAudit("platform");
    expect(audit.map((a) => [a.actorId, a.before, a.after])).toEqual([
      ["admin1", SETTINGS["evidence.retention_days"].default, 7],
      ["admin2", 7, 9],
    ]);
  });

  it("keeps the value when the admin account is erased", async () => {
    const { app, store } = setup();
    await putAs(app, ADMIN, "evidence.retention_days", 7);
    await store.eraseUserData("admin1", "erased@invalid");
    expect(await valueFor(app, "u1", "evidence.retention_days")).toBe(7);
  });

  it("refuses a change by a non-admin", async () => {
    const { app } = setup();
    expect((await putAs(app, USER, "evidence.retention_days", 7)).statusCode).toBe(403);
    expect(await valueFor(app, "u1", "evidence.retention_days")).toBe(
      SETTINGS["evidence.retention_days"].default,
    );
  });

  it("ignores a row of an admin setting stored under a user", async () => {
    const { app, store } = setup();
    await store.saveSetting("u1", "evidence.retention_days", 1, {
      id: "a1",
      userId: "u1",
      actorId: "u1",
      key: "evidence.retention_days",
      before: 30,
      after: 1,
      at: NOW.toISOString(),
    });
    expect(await valueFor(app, "u1", "evidence.retention_days")).toBe(
      SETTINGS["evidence.retention_days"].default,
    );
  });

  it.each([
    ["without the fresh flag", undefined],
    ["with a flag that is not true", "false"],
  ])("refuses an admin %s", async (_name, flag) => {
    const { app, store } = setup();
    const headers: Record<string, string> = { "x-user-id": "admin1", "x-user-role": "admin" };
    if (flag !== undefined) headers["x-session-fresh"] = flag;
    const res = await putAs(app, headers, "evidence.retention_days", 7);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("gateway.fresh_session_required");
    expect(await valueFor(app, "u1", "evidence.retention_days")).toBe(
      SETTINGS["evidence.retention_days"].default,
    );
    expect(await store.listSettingAudit("platform")).toEqual([]);
  });

  it("needs no fresh session for a user setting", async () => {
    const { app } = setup();
    expect((await put(app, "budget.cycle_weeks", 6)).statusCode).toBe(200);
  });

  it("shows the change in the admin audit log, and only admin settings", async () => {
    const { app } = setup();
    await put(app, "budget.cycle_weeks", 6);
    await putAs(app, ADMIN, "evidence.max_file_mb", 3);
    const res = await app.inject({ method: "GET", url: "/admin/audit", headers: ADMIN });
    expect(res.json().data.entries).toEqual([
      {
        id: expect.any(String),
        actorId: "admin1",
        action: "setting.changed",
        targetId: "evidence.max_file_mb",
        before: { key: "evidence.max_file_mb", value: SETTINGS["evidence.max_file_mb"].default },
        after: { key: "evidence.max_file_mb", value: 3 },
        at: NOW.toISOString(),
      },
    ]);
  });
});
