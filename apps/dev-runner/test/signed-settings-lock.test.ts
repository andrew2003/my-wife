import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const CYCLE = "22222222-2222-4222-8222-222222222222";
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

describe("settings of a signed cycle in the dev runner", () => {
  it("lets identity refuse an edit once rules holds a signed contract", async () => {
    runner = await startAll(config, { ephemeralPorts: true });
    const headers = { "content-type": "application/json", "x-user-id": "u1" };
    const put = (value: number) =>
      fetch(`${runner!.urls.identity}/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ key: "penalty.overspend_percent", value }),
      });
    expect((await put(80)).status).toBe(200);
    const signed = await fetch(`${runner.urls.rules}/contracts/sign`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cycleId: CYCLE }),
    });
    expect(signed.status).toBe(200);
    expect((await put(10)).status).toBe(409);
  });
});
