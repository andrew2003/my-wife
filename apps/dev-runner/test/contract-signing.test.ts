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

describe("signing a contract in the dev runner", () => {
  it("records the tiers, cap and unlock the user set in identity", async () => {
    runner = await startAll(config, { ephemeralPorts: true });
    const headers = { "content-type": "application/json", "x-user-id": "u1" };
    const thresholds = [{ points: 3, amountVnd: 10000 }];
    const values = {
      "fault.thresholds": thresholds,
      "penalty.weekly_cap_vnd": 90000,
      "contract.penalty_savings_unlock": { date: "2027-03-31" },
    };
    for (const [key, value] of Object.entries(values)) {
      const saved = await fetch(`${runner.urls.identity}/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ key, value }),
      });
      expect(saved.status).toBe(200);
    }
    const signed = await fetch(`${runner.urls.rules}/contracts/sign`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cycleId: CYCLE }),
    });
    expect(signed.status).toBe(200);
    const { data } = (await signed.json()) as { data: { contract: { summary: unknown } } };
    expect(data.contract.summary).toMatchObject({
      thresholds,
      weeklyCapVnd: 90000,
      penaltySavingsUnlock: { kind: "maturity_date", value: "2027-03-31" },
    });
  });
});
