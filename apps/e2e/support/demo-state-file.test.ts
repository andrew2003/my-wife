import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { sep } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const DEVELOPER_FILE = "/home/someone/.demo/demo-state.json";

afterAll(() => vi.unstubAllEnvs());

describe("demo state of the end-to-end server (#1398)", () => {
  it("is a fresh file in the temporary directory, never the developer's one", async () => {
    vi.stubEnv("DEMO_STATE_FILE", DEVELOPER_FILE);
    vi.stubEnv("E2E_DEMO_STATE_FILE", "");
    const { default: config } = await import("../playwright.config");
    const servers = [config.webServer].flat();
    const file = servers[0]?.env?.DEMO_STATE_FILE ?? "";

    expect(file).not.toBe(DEVELOPER_FILE);
    expect(file.startsWith(`${tmpdir()}${sep}`)).toBe(true);
    expect(existsSync(file)).toBe(false);
  });
});
