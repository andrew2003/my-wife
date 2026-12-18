import { describe, expect, it } from "vitest";
import {
  DEFAULT_FOCUS_SWITCHES,
  FOCUS_SWITCHES_KEY,
  loadFocusSwitches,
  saveFocusSwitches,
} from "../lib/focus-switches";

const store = (raw: string | null) => ({ getItem: () => raw });

describe("focus switches", () => {
  it("start as the canvas draws them: window on, sound on, full screen off", () => {
    expect(loadFocusSwitches(store(null))).toEqual({ pip: true, sound: true, fullscreen: false });
    expect(DEFAULT_FOCUS_SWITCHES.fullscreen).toBe(false);
  });
  it("restore what the user chose on this device, except full screen", () => {
    const raw = JSON.stringify({ pip: false, sound: false, fullscreen: true });
    expect(loadFocusSwitches(store(raw))).toEqual({ pip: false, sound: false, fullscreen: false });
  });
  it("fall back to the defaults for bad storage", () => {
    expect(loadFocusSwitches(store("{"))).toEqual(DEFAULT_FOCUS_SWITCHES);
    expect(loadFocusSwitches(store('{"pip":"x"}')).pip).toBe(true);
  });
  it("save under one key and ignore a blocked storage", () => {
    const saved: Record<string, string> = {};
    saveFocusSwitches({ setItem: (k, v) => void (saved[k] = v) }, DEFAULT_FOCUS_SWITCHES);
    expect(Object.keys(saved)).toEqual([FOCUS_SWITCHES_KEY]);
    expect(() =>
      saveFocusSwitches(
        {
          setItem: () => {
            throw new Error("full");
          },
        },
        DEFAULT_FOCUS_SWITCHES,
      ),
    ).not.toThrow();
  });
});
