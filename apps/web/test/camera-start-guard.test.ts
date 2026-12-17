import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { startOnce } from "../lib/camera-monitor";

describe("starting the camera monitor", () => {
  it("ignores a second click while the first start is pending, and after it", async () => {
    let finish: () => void = () => undefined;
    const start = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const guard = { current: false };
    const first = startOnce(guard, start);
    await startOnce(guard, start);
    finish();
    await first;
    await startOnce(guard, start);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("allows another try after a failed start", async () => {
    const guard = { current: false };
    await expect(startOnce(guard, async () => Promise.reject(new Error("no")))).rejects.toThrow();
    const again = vi.fn(async () => undefined);
    await startOnce(guard, again);
    expect(again).toHaveBeenCalledTimes(1);
  });

  it("is what the start button of the component calls", () => {
    const source = readFileSync(
      new URL("../components/camera-monitor.tsx", import.meta.url),
      "utf8",
    );
    expect(source).toContain("onClick={() => void startOnce(starting, start)}");
  });
});
