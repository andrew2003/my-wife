import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { PushPublicKeyResponseSchema, PushSubscriptionResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryPushStore } from "../src/push/push-service";
import { createPushFromEnv } from "../src/push/wiring";
import { vapidKeys } from "./helpers/vapid-keys";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const KEY = Buffer.alloc(32, 3);
const keys = vapidKeys();
const ENV = {
  VAPID_PUBLIC_KEY: keys.publicKey,
  VAPID_PRIVATE_KEY: keys.privateKey,
  VAPID_SUBJECT: "mailto:ops@example.test",
};
const subscription = {
  endpoint: "https://push.example.test/send/device-one",
  expirationTime: null,
  keys: { p256dh: "BPubKey", auth: "authSecret" },
};

function build(env: Record<string, string | undefined>, secretKey: Buffer | undefined = KEY) {
  const store = new InMemoryPushStore();
  const logs: string[] = [];
  const push = createPushFromEnv(env, {
    store,
    secretKey,
    now: () => new Date("2026-12-17T00:00:00.000Z"),
    log: (line) => logs.push(line),
  });
  return { app: createApp(config, { push }), store, push, logs };
}

const asUser = (userId: string) => ({ "x-user-id": userId });

describe("web push routes", () => {
  it("returns the VAPID public key and never the private key", async () => {
    const { app } = build(ENV);
    const res = await app.inject({ url: "/push/public-key", headers: asUser("u1") });
    expect(res.statusCode).toBe(200);
    expect(PushPublicKeyResponseSchema.parse(res.json())).toEqual({
      ok: true,
      data: { publicKey: keys.publicKey },
    });
    expect(res.body).not.toContain(keys.privateKey);
    expect((await app.inject({ url: "/push/public-key" })).statusCode).toBe(401);
    await app.close();
  });

  it("saves a subscription for the signed-in user only, sealed", async () => {
    const { app, store } = build(ENV);
    const res = await app.inject({
      method: "POST",
      url: "/push/subscriptions",
      headers: asUser("u1"),
      payload: subscription,
    });
    expect(res.statusCode).toBe(201);
    const body = PushSubscriptionResponseSchema.parse(res.json());
    expect(body.ok).toBe(true);
    expect(await store.listByUser("u1")).toHaveLength(1);
    expect(await store.listByUser("u2")).toHaveLength(0);
    expect(JSON.stringify(store.dump())).not.toContain("device-one");
    expect(res.body).not.toContain("device-one");
    await app.close();
  });

  it.each([
    ["nothing is configured", {}],
    ["the private key is missing", { ...ENV, VAPID_PRIVATE_KEY: "" }],
    ["the pair does not match", { ...ENV, VAPID_PRIVATE_KEY: vapidKeys().privateKey }],
    [
      "the keys are swapped",
      { ...ENV, VAPID_PUBLIC_KEY: keys.privateKey, VAPID_PRIVATE_KEY: keys.publicKey },
    ],
    ["there is no contact subject", { ...ENV, VAPID_SUBJECT: undefined }],
  ])("answers an error code and still starts when %s", async (_name, env) => {
    const { app, logs } = build(env);
    await app.ready();
    const res = await app.inject({ url: "/push/public-key", headers: asUser("u1") });
    expect(res.statusCode).toBe(503);
    expect(PushPublicKeyResponseSchema.parse(res.json())).toEqual({
      ok: false,
      error: { code: "notify.push_unavailable" },
    });
    const saved = await app.inject({
      method: "POST",
      url: "/push/subscriptions",
      headers: asUser("u1"),
      payload: subscription,
    });
    expect(saved.statusCode).toBe(503);
    for (const secret of [keys.privateKey, keys.publicKey]) {
      expect(logs.join("\n")).not.toContain(secret);
    }
    await app.close();
  });

  it("is off without the key that seals subscriptions", () => {
    expect(
      createPushFromEnv(ENV, {
        store: new InMemoryPushStore(),
        secretKey: undefined,
        now: () => new Date(),
      }),
    ).toBeUndefined();
  });

  it("takes the admin address as the contact when no subject is set", () => {
    const { push } = build({
      ...ENV,
      VAPID_SUBJECT: undefined,
      ADMIN_EMAIL: "admin@example.test",
    });
    expect(push?.publicKey).toBe(keys.publicKey);
  });
});
