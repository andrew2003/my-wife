/** MW-549 (#1341): the demo clock can start at a chosen instant and keep running. */
import { describe, expect, it } from "vitest";
import { demoClockFromEnv } from "../src/demo-clock";

/** 00:18 in Asia/Ho_Chi_Minh, the start that failed. */
const REAL = new Date("2026-11-27T17:18:00.000Z");

function ticking() {
  let at = REAL.getTime();
  return { read: () => new Date(at), advance: (ms: number) => (at += ms) };
}

describe("demoClockFromEnv", () => {
  it("follows the real clock when nothing is set", () => {
    const real = ticking();
    const clock = demoClockFromEnv({}, real.read);
    real.advance(5_000);
    expect(clock).toMatchObject({ mode: "real" });
    expect(clock.now()).toEqual(real.read());
  });

  it("stands still with DEMO_NOW", () => {
    const real = ticking();
    const clock = demoClockFromEnv({ DEMO_NOW: "2026-11-28T02:35:00Z" }, real.read);
    real.advance(5_000);
    expect(clock.mode).toBe("pinned");
    expect(clock.now().toISOString()).toBe("2026-11-28T02:35:00.000Z");
  });

  it("starts at DEMO_CLOCK_START and advances with the real clock", () => {
    const real = ticking();
    const clock = demoClockFromEnv({ DEMO_CLOCK_START: "2026-11-28T02:35:00Z" }, real.read);
    expect(clock.mode).toBe("shifted");
    expect(clock.now().toISOString()).toBe("2026-11-28T02:35:00.000Z");
    real.advance(90_000);
    expect(clock.now().toISOString()).toBe("2026-11-28T02:36:30.000Z");
  });

  it("treats empty values as unset", () => {
    expect(demoClockFromEnv({ DEMO_NOW: "", DEMO_CLOCK_START: "" }).mode).toBe("real");
  });

  it.each(["DEMO_NOW", "DEMO_CLOCK_START"])("refuses a %s that is no date", (key) => {
    expect(() => demoClockFromEnv({ [key]: "soon" })).toThrow(`${key} must be an ISO 8601`);
  });

  it("refuses both at once", () => {
    const env = { DEMO_NOW: "2026-11-28T02:35:00Z", DEMO_CLOCK_START: "2026-11-28T02:35:00Z" };
    expect(() => demoClockFromEnv(env)).toThrow("DEMO_NOW and DEMO_CLOCK_START");
  });
});
