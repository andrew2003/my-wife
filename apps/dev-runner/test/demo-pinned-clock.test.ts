/**
 * MW-532 (#1304): with `DEMO_NOW` the services run on a simulated clock, so whatever plays the
 * user's part in the demo seed has to tell the same time. Clocks are wired as in `main.ts`.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createMemoryStore } from "@my-wife/identity";
import { aiDemoOptions } from "../src/ai-options";
import { createDemoBankMail } from "../src/demo-bank-mail";
import { demoConfigEnv, startDemoFakes, type DemoFakes } from "../src/demo-fakes";
import { prepareDemoLogin, type DemoLogin } from "../src/demo-login";
import { DEMO_BANK_MAIL_USER_ID, publishConnectionsSetup } from "../src/demo-onboarding";
import { seedDemoSetupServices } from "../src/demo-setup";
import { startAll, type Runner } from "../src/runner";

const env = {
  DEMO_LOGIN: "1",
  WEB_URL: "http://localhost:3000",
  DEMO_STATE_FILE: join(mkdtempSync(join(tmpdir(), "demo-pinned-")), "state.json"),
};
const SECRET = "s".repeat(40);
/** The canvas date of docs/web-data-map.md, far from the real clock of any test run. */
const DEMO_NOW = new Date("2026-11-28T02:35:00Z");
const now = () => DEMO_NOW;
const config = loadConfig({ SESSION_SECRET: SECRET, LOG_LEVEL: "silent", ...demoConfigEnv(env) });
const store = createMemoryStore();
let login: DemoLogin | undefined;
let fakes: DemoFakes | undefined;
let runner: Runner | undefined;

afterAll(async () => {
  await login?.stop();
  await runner?.stop();
  await fakes?.stop();
});

describe("demo seed with DEMO_NOW", () => {
  beforeAll(async () => {
    login = await prepareDemoLogin({ env, store, secret: SECRET, now: new Date(), port: 0 });
    const bank = (await createDemoBankMail({
      env,
      ingestUrl: () => runner!.urls.ingest,
      budgetUrl: () => runner!.urls.budget,
    }))!;
    fakes = await startDemoFakes({
      env,
      port: 0,
      now,
      notifyUrl: () => runner!.urls.notify,
      deliverTestReceipt: () => bank.deliverTestReceipts(DEMO_BANK_MAIL_USER_ID),
    });
    runner = await startAll(config, {
      ephemeralPorts: true,
      env,
      identity: { store },
      budget: { now },
      schedule: { now },
      rules: { now },
      sync: { now },
      ai: aiDemoOptions(env),
      notify: { ...fakes!.notify, now },
      ingest: bank.ingest,
    });
    await publishConnectionsSetup(runner, DEMO_NOW);
    await seedDemoSetupServices({ runner, fakesUrl: fakes!.url, bank, now: DEMO_NOW });
  });

  it("completes, and the made-up Discord user's /link is accepted", async () => {
    const res = await fetch(`${runner!.urls.notify}/channels/discord`, {
      headers: { "x-user-id": DEMO_BANK_MAIL_USER_ID },
    });
    expect(await res.json()).toMatchObject({ data: { connected: true } });
  });
});
