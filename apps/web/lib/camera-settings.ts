import { GetSettingsResponseSchema } from "@my-wife/contracts";
import { cameraThresholds, settingNumber, type CameraThresholds } from "./camera-signals";

/**
 * How long the settings may take. Monitoring must not wait for a slow server, or the missing
 * heartbeat would count against the user.
 */
const SETTINGS_TIMEOUT_MS = 3000;

export interface CameraSettings {
  thresholds: CameraThresholds;
  /** `monitor.camera_fps`. */
  framesPerSecond: number;
}

/** The user's camera settings (ADR 0084); the registry defaults when they cannot be read. */
export async function loadCameraSettings(
  doFetch: (url: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<CameraSettings> {
  let values: Record<string, unknown> = {};
  try {
    const res = await doFetch("/api/settings", {
      cache: "no-store",
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    });
    const parsed = GetSettingsResponseSchema.safeParse(await res.json());
    if (res.ok && parsed.success && parsed.data.ok) values = parsed.data.data.values;
  } catch {
    // the defaults apply
  }
  return {
    thresholds: cameraThresholds(values),
    framesPerSecond: settingNumber("monitor.camera_fps", values),
  };
}
