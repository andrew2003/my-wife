import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import {
  CAMERA_DELEGATE,
  DATABASE_URL,
  FAKE_VIDEO,
  NATS_SUBJECT_PREFIX,
  SESSION_COOKIE_FILE,
  WEB_PORT,
  WEB_URL,
} from "./support/env";
import { e2eClockStart } from "./support/e2e-clock";
import { e2eServerEnv } from "./support/server-env";

const root = new URL("../..", import.meta.url).pathname;
// Set once; the test workers inherit it, so they know the server's day.
process.env.E2E_CLOCK_START ||= e2eClockStart(new Date());
// A new file per run: the developer's `.demo/demo-state.json` is neither read nor written.
process.env.E2E_DEMO_STATE_FILE ||= join(
  tmpdir(),
  `mywife-e2e-demo-state-${process.pid}-${Date.now()}.json`,
);

export default defineConfig({
  testDir: "./tests",
  // Runs under Vitest (vitest.config.ts): it drives services in process, without a browser.
  testIgnore: [
    "**/money.spec.ts",
    "**/money-extended.spec.ts",
    "**/time.spec.ts",
    "**/time-extended.spec.ts",
    "**/routines.spec.ts",
    "**/routines-extended.spec.ts",
    "**/routines-committed.spec.ts",
    "**/ai-extended.spec.ts",
    "**/fault-evidence.spec.ts",
    "**/onboarding-extended.spec.ts",
  ],
  workers: 1,
  fullyParallel: false,
  retries: 0,
  forbidOnly: true,
  reporter: [["list"]],
  use: {
    baseURL: WEB_URL,
    trace: "retain-on-failure",
    ...devices["Desktop Chrome"],
    headless: true,
    launchOptions: {
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-video-capture=${FAKE_VIDEO}`,
        "--disable-gpu",
      ],
    },
    permissions: ["camera"],
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      // All ten services in one Node process (ADR 0007); gateway listens on 4000.
      command: "pnpm --filter @my-wife/dev-runner start",
      cwd: root,
      url: "http://127.0.0.1:4000/health",
      reuseExistingServer: false,
      timeout: 60_000,
      env: e2eServerEnv(process.env, {
        DATABASE_URL,
        DEMO_STATE_FILE: process.env.E2E_DEMO_STATE_FILE,
        DEMO_CLOCK_START: process.env.E2E_CLOCK_START,
        NATS_SUBJECT_PREFIX,
        LOG_LEVEL: "warn",
        E2E_SEED_SESSION: "1",
        E2E_SESSION_COOKIE_FILE: SESSION_COOKIE_FILE,
        DEMO_LOGIN: "1",
        WEB_URL,
        SESSION_SECRET: "e2e-only-secret-e2e-only-secret-0000",
      }),
    },
    {
      // Production build, built by scripts/run.mjs before the run.
      command: "pnpm --filter @my-wife/web start",
      cwd: root,
      url: WEB_URL,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        PORT: String(WEB_PORT),
        HOSTNAME: "127.0.0.1",
        UI_LANGUAGE: "en",
        CAMERA_ANALYSIS_DELEGATE: CAMERA_DELEGATE,
        GATEWAY_URL: "http://127.0.0.1:4000",
      },
    },
  ],
});
