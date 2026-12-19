import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createMemoryStore } from "@my-wife/identity";
import { DEMO_USER_ID, createDemoWorld, resetDemoState } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";

/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
const NOW = new Date("2026-11-28T02:35:00.000Z");
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

describe("demo settings of the Settings screen (B-117)", () => {
  const store = createMemoryStore();
  let runner: Runner;

  beforeAll(async () => {
    await resetDemoState({ store, world: createDemoWorld(), now: NOW });
    runner = await startAll(config, { ephemeralPorts: true, identity: { store } });
  });

  afterAll(async () => {
    await runner?.stop();
  });

  it("reads the evening digest time and withdrawal percent of the artboard", async () => {
    const res = await fetch(`${runner.urls.identity}/settings`, {
      headers: { "x-user-id": DEMO_USER_ID },
    });
    const body = (await res.json()) as { data: { values: Record<string, unknown> } };
    expect(body.data.values["notify.evening_digest_time"]).toBe("21:00");
    expect(body.data.values["penalty.withdrawal_extra_percent"]).toBe(10);
  });
});
