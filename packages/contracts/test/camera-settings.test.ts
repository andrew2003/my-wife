import { describe, expect, it } from "vitest";
import { SETTINGS, SettingKeySchema, validateSettingValue } from "../src/settings/registry";

const THRESHOLDS = [
  ["monitor.camera_covered_variance_below", 20, [0.5, 200], [0, -1, 20000]],
  ["monitor.looking_away_yaw_degrees", 30, [1, 90], [0, 91]],
  ["monitor.head_down_pitch_degrees", 20, [1, 90], [0, 91]],
  ["monitor.yawn_jaw_open_above", 0.6, [0.1, 1], [0, 1.1]],
  ["monitor.drowsy_eye_closed_above", 0.5, [0.1, 1], [0, 1.1]],
  ["monitor.drowsy_seconds", 2, [1, 10], [0, 1.5]],
  ["monitor.camera_covered_confirm_seconds", 3, [1, 10], [0, 1.5]],
] as const;

describe("camera analysis thresholds (ADR 0084)", () => {
  it.each(THRESHOLDS)("%s defaults to %s and checks its range", (key, value, ok, refused) => {
    expect(SETTINGS[key]).toMatchObject({ default: value, owner: "web", scope: "user" });
    for (const v of ok) expect(validateSettingValue(key, v).success, `${v}`).toBe(true);
    for (const v of refused) expect(validateSettingValue(key, v).success, `${v}`).toBe(false);
  });

  it("gives camera_off no duration setting (spec 21, decision #737)", () => {
    expect(SettingKeySchema.safeParse("monitor.camera_off_seconds").success).toBe(false);
  });
});
