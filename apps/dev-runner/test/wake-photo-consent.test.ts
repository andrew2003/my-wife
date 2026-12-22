import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

describe("wake_photo consent in the dev runner", () => {
  it("lets schedule refuse the raise to commit without the consent", async () => {
    runner = await startAll(config, { ephemeralPorts: true });
    const res = await fetch(`${runner.urls.schedule}/routines/level-changes`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": "u1" },
      body: JSON.stringify({ routineId: "wake", from: "remind", to: "commit" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      ok: false,
      error: { code: "schedule.wake_photo_consent_required" },
    });
  });

  it("lets identity refuse a revoke while schedule has wake-up at commit", async () => {
    runner = await startAll(config, { ephemeralPorts: true });
    const headers = { "content-type": "application/json", "x-user-id": "u1" };
    const post = (url: string, body: object) =>
      fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    const revoke = () =>
      fetch(`${runner!.urls.identity}/consents/wake_photo`, {
        method: "DELETE",
        headers: { "x-user-id": "u1" },
      });

    const granted = await post(`${runner.urls.identity}/consents`, {
      kind: "wake_photo",
      textVersion: 1,
    });
    expect(granted.status).toBe(200);
    const raised = await post(`${runner.urls.schedule}/routines/level-changes`, {
      routineId: "wake",
      from: "remind",
      to: "commit",
    });
    expect(raised.status).toBe(200);

    const refused = await revoke();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      ok: false,
      error: { code: "identity.consent_required" },
    });
  });
});
