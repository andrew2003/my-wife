/**
 * MW-670 (#1551): a freshly reset demo that runs for several minutes raises no fault and no
 * reason ticket beyond the seeded ones, whatever the hour it was started. This starts the real
 * `main.ts` and never calls a job: only the clock and the intervals are faked.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEMO_USER_ID } from "../src/demo-state";

const MIN = 60_000;
const BOOT_TIMEOUT_MS = 60_000;

let shutdown: (() => void) | undefined;

afterEach(async () => {
  shutdown?.();
  shutdown = undefined;
  await new Promise((resolve) => setTimeout(resolve, 200));
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function startDemo(start: string) {
  const env = {
    DEMO_LOGIN: "1",
    WEB_URL: "http://localhost:3000",
    DEMO_CLOCK_START: start,
    DEMO_NOW: "",
    E2E_SEED_SESSION: "",
    DATABASE_URL: "",
    DEMO_STATE_FILE: join(mkdtempSync(join(tmpdir(), "demo-quiet-")), "state.json"),
    DEV_RUNNER_EPHEMERAL_PORTS: "1",
    DEV_RUNNER_NO_NATS: "1",
    DEV_RUNNER_NO_REDIS: "1",
    LOG_LEVEL: "silent",
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval"],
    now: new Date(start),
  });
  vi.resetModules();
  const log = vi.spyOn(console, "log");
  const before = process.listeners("SIGINT");
  await import("../src/main");
  const added = process.listeners("SIGINT").filter((l) => !before.includes(l));
  shutdown = () =>
    added.forEach((listener) => {
      listener("SIGINT");
      process.off("SIGINT", listener);
    });
  const started = log.mock.calls
    .map(([line]) => String(line))
    .find((line) => line.includes("dev-runner started"));
  log.mockRestore();
  return (JSON.parse(started!) as { urls: Record<string, string> }).urls;
}

async function read<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { "x-user-id": DEMO_USER_ID } });
  const json = (await res.json()) as { ok: boolean; data: T };
  expect(json.ok, `${url} ${res.status}`).toBe(true);
  return json.data;
}

async function record(urls: Record<string, string>) {
  const { faults } = await read<{ faults: { id: string; type: string; status: string }[] }>(
    `${urls.rules}/faults?limit=50`,
  );
  const tickets = await read<unknown>(`${urls.monitor}/tickets/open`);
  return { faults: faults.map((f) => `${f.id} ${f.type} ${f.status}`).sort(), tickets };
}

/** Advances the clock minute by minute; the timers do not await a run, so calls get real time. */
async function run(minutes: number) {
  for (let i = 0; i < minutes; i++) {
    await vi.advanceTimersByTimeAsync(MIN);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Local times (Asia/Ho_Chi_Minh, UTC+7). Today's monitored block runs 09:00 to 10:30. */
const STARTS: [string, string][] = [
  ["00:03 on a Saturday", "2026-12-25T17:03:00Z"],
  ["00:03 on a Monday", "2026-12-27T17:03:00Z"],
  ["06:00, early morning", "2026-12-25T23:00:00Z"],
  ["08:58, just before the block", "2026-12-26T01:58:00Z"],
  ["09:03, inside the grace period", "2026-12-26T02:03:00Z"],
  ["09:35, during the block", "2026-12-26T02:35:00Z"],
  ["10:28, at the end of the block", "2026-12-26T03:28:00Z"],
  ["11:00, after the block", "2026-12-26T04:00:00Z"],
  ["23:57, across midnight", "2026-12-26T16:57:00Z"],
];

describe("a freshly reset demo stays quiet", () => {
  it.each(STARTS)(
    "adds no fault or ticket when started at %s",
    async (_name, start) => {
      const urls = await startDemo(start);
      const seeded = await record(urls);
      await run(10);
      expect(await record(urls)).toEqual(seeded);
    },
    BOOT_TIMEOUT_MS,
  );

  it(
    "still judges a focus block that starts hours after the reset",
    async () => {
      // 06:00 local; the block starts three hours later and nobody starts a focus session.
      const urls = await startDemo("2026-12-25T23:00:00Z");
      const seeded = await record(urls);
      vi.setSystemTime(new Date("2026-12-26T02:10:00Z"));
      await run(3);
      const added = (await record(urls)).faults.filter((f) => !seeded.faults.includes(f));
      expect(added.filter((f) => f.includes("late_start"))).toHaveLength(1);
    },
    BOOT_TIMEOUT_MS,
  );
});
