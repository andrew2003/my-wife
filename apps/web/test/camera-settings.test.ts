import { describe, expect, it, vi } from "vitest";
import { SETTINGS } from "@my-wife/contracts";
import { loadCameraSettings } from "../lib/camera-settings";
import { cameraThresholds } from "../lib/camera-signals";

const reply = (values: Record<string, unknown>) =>
  vi.fn(async () => Response.json({ ok: true, data: { values } }));
const fallback = {
  framesPerSecond: SETTINGS["monitor.camera_fps"].default,
  thresholds: cameraThresholds(),
};

describe("camera settings of the user", () => {
  it("reads the thresholds and the frame rate from the settings API", async () => {
    const doFetch = reply({
      "monitor.camera_fps": 5,
      "monitor.camera_covered_variance_below": 44,
    });
    const settings = await loadCameraSettings(doFetch);
    expect(doFetch).toHaveBeenCalledWith("/api/settings", expect.anything());
    expect(settings.framesPerSecond).toBe(5);
    expect(settings.thresholds.coveredVarianceBelow).toBe(44);
    expect(settings.thresholds.yawDegrees).toBe(fallback.thresholds.yawDegrees);
  });

  it.each([
    ["the request fails", async () => Promise.reject(new Error("offline"))],
    ["the server answers an error", async () => new Response("no", { status: 500 })],
    ["the body is not the contract", async () => Response.json({ hello: 1 })],
  ])("falls back to the registry defaults when %s", async (_name, doFetch) => {
    expect(await loadCameraSettings(doFetch)).toEqual(fallback);
  });
});
