/**
 * MW-549 (#1341): the demo starts at any time of day. `main.ts` runs as its own process, with the
 * whole seed, on ports the OS picks and without NATS or Redis.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { buildDemoState } from "../src/demo-state";

const PACKAGE_DIR = new URL("..", import.meta.url).pathname;
const START_TIMEOUT_MS = 60_000;

function freshStateFile(): string {
  return join(mkdtempSync(join(tmpdir(), "demo-startup-")), "state.json");
}

/** A state file as written before the demo had calendar settings (#1398). */
function oldStateFile(): string {
  const state = buildDemoState(new Date("2026-11-20T02:00:00Z"));
  delete state.settings["sync.calendar_providers"];
  delete state.settings["sync.calendar_content"];
  const file = freshStateFile();
  writeFileSync(file, JSON.stringify(state), "utf8");
  return file;
}

/** Starts the dev runner and resolves once it is up; rejects with its output when it exits. */
function startsDemo(clock: Record<string, string>, stateFile = freshStateFile()): Promise<void> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: PACKAGE_DIR,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DEMO_LOGIN: "1",
      WEB_URL: "http://localhost:3000",
      LOG_LEVEL: "silent",
      DEMO_STATE_FILE: stateFile,
      DEV_RUNNER_EPHEMERAL_PORTS: "1",
      DEV_RUNNER_NO_NATS: "1",
      DEV_RUNNER_NO_REDIS: "1",
      ...clock,
    },
  });
  let output = "";
  return new Promise<void>((resolve, reject) => {
    const exited = new Promise<void>((done) => child.once("exit", () => done()));
    const finish = (err?: Error) => {
      clearTimeout(timer);
      child.kill("SIGKILL");
      void exited.then(() => (err ? reject(err) : resolve()));
    };
    const timer = setTimeout(
      () => finish(new Error(`the demo did not start in time\n${output}`)),
      START_TIMEOUT_MS,
    );
    const read = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.includes('"msg":"dev-runner started"')) finish();
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (!output.includes('"msg":"dev-runner started"')) {
        reject(new Error(`the demo exited with ${code}\n${output}`));
      }
    });
  });
}

/** Local times (Asia/Ho_Chi_Minh, UTC+7) around the day boundary and in the daytime. */
const STARTS: [string, string][] = [
  ["00:00 on a Monday", "2026-11-22T17:00:00Z"],
  ["00:18 on a Saturday", "2026-11-27T17:18:00Z"],
  ["06:00 on a Saturday", "2026-11-27T23:00:00Z"],
  ["23:59 on a Sunday", "2026-11-29T16:59:00Z"],
];

describe("demo start at any time of day", () => {
  it.each(STARTS)(
    "starts at %s",
    async (_name, at) => {
      await startsDemo({ DEMO_NOW: at });
    },
    START_TIMEOUT_MS + 10_000,
  );

  it(
    "starts on a running clock that begins just after midnight",
    async () => {
      await startsDemo({ DEMO_CLOCK_START: "2026-11-27T17:18:00Z" });
    },
    START_TIMEOUT_MS + 10_000,
  );

  it(
    "starts on a state saved before the calendar settings and seeds the demo calendar",
    async () => {
      // The runner exits with `provider_not_chosen` when the calendar cannot be seeded.
      await startsDemo({ DEMO_NOW: "2026-11-27T02:35:00Z" }, oldStateFile());
    },
    START_TIMEOUT_MS + 10_000,
  );
});
