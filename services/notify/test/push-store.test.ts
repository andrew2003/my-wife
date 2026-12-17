import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { loadConfig } from "@my-wife/config";
import { createDb } from "@my-wife/service-kit";
import { createApp } from "../src/app";
import { migrate } from "../src/migrate";
import { createDrizzlePushStore } from "../src/push/drizzle-push-store";
import { createPushService } from "../src/push/push-service";
import { vapidKeys } from "./helpers/vapid-keys";

const url = process.env.DATABASE_URL;
const KEY = Buffer.alloc(32, 5);
const vapid = { ...vapidKeys(), subject: "mailto:ops@example.test" };
const subscription = {
  endpoint: "https://push.example.test/send/stored-device",
  keys: { p256dh: "BStoredPubKey", auth: "storedAuthSecret" },
};

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("push subscription store (PostgreSQL)", () => {
  /** One service process: a fresh pool, store and app over the same database. */
  function start() {
    const handle = createDb(url!);
    const store = createDrizzlePushStore(handle.db);
    const push = createPushService({ store, vapid, secretKey: KEY, now: () => new Date() });
    const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
      push,
    });
    const subscribe = (userId: string, payload: object = subscription) =>
      app.inject({
        method: "POST",
        url: "/push/subscriptions",
        headers: { "x-user-id": userId },
        payload,
      });
    const stop = async () => void (await app.close(), await handle.close());
    return { handle, store, app, subscribe, stop };
  }

  beforeAll(async () => {
    const handle = createDb(url!);
    await migrate(handle.db);
    await handle.db.execute(sql.raw("DELETE FROM notify.push_subscription"));
    await handle.close();
  });
  afterAll(async () => {
    const handle = createDb(url!);
    await handle.db.execute(sql.raw("DELETE FROM notify.push_subscription"));
    await handle.close();
  });

  it("keeps a subscription across a restart, sealed and per user", async () => {
    const first = start();
    const saved = await first.subscribe("u1");
    expect(saved.statusCode).toBe(201);
    await first.stop();

    const second = start();
    expect((await second.store.listByUser("u1")).map((r) => r.id)).toEqual([saved.json().data.id]);
    expect(await second.store.listByUser("u2")).toEqual([]);
    const rows = await second.handle.db.execute(sql.raw("SELECT * FROM notify.push_subscription"));
    const dump = JSON.stringify(rows.rows);
    expect(dump).not.toContain("stored-device");
    expect(dump).not.toContain("storedAuthSecret");
    await second.stop();
  });

  it("stores one row per device, refreshing its keys, even when posted twice at once", async () => {
    const service = start();
    const rotated = { ...subscription, keys: { p256dh: "BNew", auth: "newAuth" } };
    const [a, b] = await Promise.all([service.subscribe("u3"), service.subscribe("u3", rotated)]);
    expect(a.json().data.id).toBe(b.json().data.id);
    const [before] = await service.store.listByUser("u3");
    await service.subscribe("u3", { ...subscription, keys: { p256dh: "BLast", auth: "lastAuth" } });
    const after = await service.store.listByUser("u3");
    expect(after).toHaveLength(1);
    expect(after[0]!.sealed).not.toBe(before!.sealed);
    await service.store.remove("u2", after[0]!.id);
    expect(await service.store.listByUser("u3")).toHaveLength(1);
    await service.store.remove("u3", after[0]!.id);
    expect(await service.store.listByUser("u3")).toEqual([]);
    await service.stop();
  });
});
