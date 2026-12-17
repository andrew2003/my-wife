import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { PushPublicKeyResponseSchema, PushSubscriptionResponseSchema } from "@my-wife/contracts";
import { createApp as gateway } from "@my-wife/gateway";
import { vapidKeys } from "../../../services/notify/test/helpers/vapid-keys";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const keys = vapidKeys();
let runner: Runner;
let front: ReturnType<typeof gateway>;

beforeAll(async () => {
  runner = await startAll(config, {
    ephemeralPorts: true,
    env: {
      VAPID_PUBLIC_KEY: keys.publicKey,
      VAPID_PRIVATE_KEY: keys.privateKey,
      VAPID_SUBJECT: "mailto:ops@example.test",
    },
  });
  // A gateway of its own: the runner's one points at fixed ports. Sessions are faked.
  front = gateway(
    config,
    {},
    {
      upstreams: { ...runner.urls },
      fetch: (async (url: string, init?: RequestInit) =>
        url.endsWith("/sessions/verify")
          ? new Response(JSON.stringify({ ok: true, data: { user: { id: "u1" } } }))
          : fetch(url, init)) as typeof fetch,
    },
  );
});
afterAll(async () => {
  await front?.close();
  await runner?.stop();
});

describe("push routes of the running app, through the gateway", () => {
  const headers = { cookie: "mw_session=s" };

  it("needs a session", async () => {
    expect((await front.inject({ url: "/api/push/public-key" })).statusCode).toBe(401);
  });

  it("returns the public key only and saves a subscription", async () => {
    const key = await front.inject({ url: "/api/push/public-key", headers });
    expect(PushPublicKeyResponseSchema.parse(key.json())).toMatchObject({
      data: { publicKey: keys.publicKey },
    });
    expect(key.body).not.toContain(keys.privateKey);
    const saved = await front.inject({
      method: "POST",
      url: "/api/push/subscriptions",
      headers,
      payload: {
        endpoint: "https://push.example.test/send/runner-device",
        keys: { p256dh: "BPubKey", auth: "authSecret" },
      },
    });
    expect(saved.statusCode).toBe(201);
    expect(PushSubscriptionResponseSchema.parse(saved.json()).ok).toBe(true);
  });
});
