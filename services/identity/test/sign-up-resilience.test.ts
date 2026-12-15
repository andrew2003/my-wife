import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp, createMemoryStore } from "../src/index";

const NOW = new Date("2026-01-01T00:00:00Z");
const ADMIN = { "x-user-role": "admin", "x-user-id": "admin-1" };

function setup(failing = false) {
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" });
  const state = { failing };
  const events: EventEnvelope[] = [];
  const store = createMemoryStore();
  const app = createApp(config, {
    store,
    now: () => NOW,
    publish: (e) => {
      if (state.failing) throw new Error("nats down");
      events.push(e);
    },
  });
  return { app, store, state, events };
}

describe("allowlist endpoint guard", () => {
  it("requires the admin user id header", async () => {
    const res = await setup().app.inject({
      method: "POST",
      url: "/admin/allowlist",
      headers: { "x-user-role": "admin" },
      payload: { email: "a@x.com" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("refuses a non-admin role", async () => {
    const res = await setup().app.inject({
      method: "POST",
      url: "/admin/allowlist",
      headers: { "x-user-role": "user", "x-user-id": "u1" },
      payload: { email: "a@x.com" },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("publish failures on the allowlist", () => {
  it("answers 201 and keeps the entry when publish fails; a retry does not duplicate it", async () => {
    const c = setup(true);
    const first = await c.app.inject({
      method: "POST",
      url: "/admin/allowlist",
      headers: ADMIN,
      payload: { email: "a@x.com" },
    });
    expect(first.statusCode).toBe(201);
    c.state.failing = false;
    const retry = await c.app.inject({
      method: "POST",
      url: "/admin/allowlist",
      headers: ADMIN,
      payload: { email: "a@x.com" },
    });
    expect(retry.statusCode).toBe(200);
    expect(await c.store.countAllowlist()).toBe(1);
  });
});
