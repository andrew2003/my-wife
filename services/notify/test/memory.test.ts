import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { MemoryReport } from "./helpers/memory-probe";

const run = promisify(execFile);

/** Container limit of the notify service (CLAUDE.md resource budget). */
const LIMIT_MB = 256;
const USERS = 500;

describe("notify memory with one bot per user", () => {
  it("stays under the container limit idle and while delivering, with no client per user", async () => {
    // A fresh Node process, so the figure is the service's RSS and not the test runner's.
    const { stdout } = await run(
      "pnpm",
      ["exec", "tsx", "scripts/measure-memory.ts", String(USERS)],
      { env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=2048 --expose-gc" } },
    );
    const report = JSON.parse(stdout.trim().split("\n").at(-1)!) as MemoryReport;
    console.log(`notify memory report: ${JSON.stringify(report)}`);
    expect(report.users).toBe(USERS);
    expect(report.idleRssMb).toBeLessThan(LIMIT_MB);
    expect(report.deliveringRssMb).toBeLessThan(LIMIT_MB);
    expect(report.peakRssMb).toBeLessThan(LIMIT_MB);
    // Handles must not scale with users: sockets are pooled, not held per user.
    expect(report.handlesAfter - report.handlesBefore).toBeLessThan(USERS / 10);
  }, 120_000);
});
