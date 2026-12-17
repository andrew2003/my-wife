import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp as createGateway } from "@my-wife/gateway";
import { createMemoryStore } from "@my-wife/identity";
import { seedE2eSession } from "../src/e2e-session";
import { startAll, type Runner } from "../src/runner";

const SECRET = "s".repeat(40);
let dir: string;
let runner: Runner | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "onboarding-events-"));
});
afterEach(async () => {
  await runner?.stop();
  runner = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe("onboarding.step_completed in the dev runner", () => {
  it("generates the sample budget cycle and the standard day template", async () => {
    const file = join(dir, "cookie.txt");
    const store = createMemoryStore();
    const config = loadConfig({ SESSION_SECRET: SECRET, LOG_LEVEL: "silent" });
    await seedE2eSession({
      env: { E2E_SEED_SESSION: "1", NODE_ENV: "test", E2E_SESSION_COOKIE_FILE: file },
      store,
      secret: config.sessionSecret,
      now: new Date(),
    });
    const cookie = `mw_session=${(await readFile(file, "utf8")).trim()}`;
    runner = await startAll(config, { ephemeralPorts: true, identity: { store } });
    const { identity, budget, schedule, rules } = runner.urls;
    const gateway = await createGateway(
      config,
      {},
      { upstreams: { identity, budget, schedule, rules } },
    );
    const get = (url: string) => gateway.inject({ method: "GET", url, headers: { cookie } });
    try {
      expect((await get("/api/sample-schedule")).statusCode).toBe(404);
      const step = await gateway.inject({
        method: "POST",
        url: "/api/onboarding/steps",
        headers: { cookie },
        payload: { step: "qa_templates", skipped: true },
      });
      expect(step.statusCode).toBe(200);
      expect((await get("/api/budget/sample-cycle")).statusCode).toBe(200);
      expect((await get("/api/sample-schedule")).statusCode).toBe(404);
      const rows = (await get("/api/timetable-rows")).json().data.rows;
      expect(rows.map((r: { start: string }) => r.start)).toContain("06:00");
    } finally {
      await gateway.close();
    }
  });

  it("drafts the first cycle with the budget per cycle answered in setup", async () => {
    const config = loadConfig({ SESSION_SECRET: SECRET, LOG_LEVEL: "silent" });
    runner = await startAll(config, { ephemeralPorts: true });
    const { identity, budget } = runner.urls;
    const headers = { "content-type": "application/json", "x-user-id": "u-setup" };
    const post = (url: string, body: unknown) =>
      fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    const answered = await post(`${identity}/onboarding/setup-answers`, {
      answers: { "budget.cycle_total_vnd": 12_000_000 },
    });
    expect(answered.status).toBe(200);
    const step = await post(`${identity}/onboarding/steps`, {
      step: "qa_templates",
      skipped: false,
    });
    expect(step.status).toBe(200);
    const res = await fetch(`${budget}/budget/sample-cycle`, { headers });
    const { data } = (await res.json()) as {
      data: { categories: { cycleLimitVnd: number }[] };
    };
    expect(data.categories.reduce((sum, c) => sum + c.cycleLimitVnd, 0)).toBe(12_000_000);
  });
});
