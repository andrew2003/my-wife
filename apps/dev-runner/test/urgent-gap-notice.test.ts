import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const headers = { "x-user-id": "u1", "content-type": "application/json" };
let runner: Runner;

beforeAll(async () => {
  runner = await startAll(config, { ephemeralPorts: true });
});
afterAll(async () => {
  await runner?.stop();
});

it("tells the user the effective gap after a longer one is saved", async () => {
  const saved = await fetch(`${runner.urls.identity}/settings`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ key: "monitor.urgent_min_gap_minutes", value: 30 }),
  });
  expect(saved.ok).toBe(true);
  const res = await fetch(`${runner.urls.notify}/inbox`, { headers });
  expect(await res.text()).toContain("30");
});
