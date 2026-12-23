import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp, createMemoryStore } from "../src/index";

const KEY = Buffer.alloc(32, 7).toString("base64");

async function setup() {
  const store = createMemoryStore();
  for (const [id, state] of [
    ["u1", "active"],
    ["u2", "onboarding"],
    ["u3", "active"],
    ["u4", "closed"],
  ] as const) {
    await store.insertUser({
      id,
      email: `${id}@example.com`,
      state,
      role: "user",
      locale: "vi",
      lastSeenAt: null,
      activatedEventAt: null,
    });
    // Every account has an allowlist entry until the admin removes it.
    await store.insertAllowlistEntry({
      email: `${id}@example.com`,
      addedBy: "test",
      addedAt: "2026-01-01T00:00:00.000Z",
    });
  }
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), SECRETS_MASTER_KEY: KEY });
  return createApp(config, { store });
}

describe("GET /internal/users", () => {
  it("lists the ids of active accounts for an internal caller", async () => {
    const app = await setup();
    const res = await app.inject({
      method: "GET",
      url: "/internal/users",
      headers: { "x-internal-service": "monitor" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.userIds.sort()).toEqual(["u1", "u3"]);
  });

  it("refuses a request without the internal marker, as one forwarded by the gateway", async () => {
    const app = await setup();
    const res = await app.inject({
      method: "GET",
      url: "/internal/users",
      headers: { "x-user-id": "u1" },
    });
    expect(res.statusCode).toBe(403);
  });
});
