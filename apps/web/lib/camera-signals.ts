import { SETTINGS, type Signal } from "@my-wife/contracts";
import type { DetectedEvent } from "./camera-monitor";

/**
 * Turns what was measured on one frame into signal episodes (spec 21 section 2). Pure: it sees
 * numbers only, and its output is types, timestamps and confidence.
 */

/** Cut-offs of the analysis; every one is a setting (ADR 0084). */
export interface CameraThresholds {
  coveredVarianceBelow: number;
  yawDegrees: number;
  pitchDegrees: number;
  jawOpenAbove: number;
  eyeClosedAbove: number;
  drowsyMs: number;
  /** Time a cover must last, and time a condition must be gone before its episode ends. */
  settleMs: number;
}

type ThresholdKey =
  | "monitor.camera_covered_variance_below"
  | "monitor.looking_away_yaw_degrees"
  | "monitor.head_down_pitch_degrees"
  | "monitor.yawn_jaw_open_above"
  | "monitor.drowsy_eye_closed_above"
  | "monitor.drowsy_seconds"
  | "monitor.camera_covered_confirm_seconds";

/** The user's value of a numeric setting, or the registry default when missing or invalid. */
export function settingNumber(
  key: ThresholdKey | "monitor.camera_fps",
  values: Record<string, unknown>,
): number {
  const parsed = SETTINGS[key].schema.safeParse(values[key]);
  return parsed.success ? parsed.data : SETTINGS[key].default;
}

export function cameraThresholds(values: Record<string, unknown> = {}): CameraThresholds {
  const read = (key: ThresholdKey) => settingNumber(key, values);
  return {
    coveredVarianceBelow: read("monitor.camera_covered_variance_below"),
    yawDegrees: read("monitor.looking_away_yaw_degrees"),
    pitchDegrees: read("monitor.head_down_pitch_degrees"),
    jawOpenAbove: read("monitor.yawn_jaw_open_above"),
    eyeClosedAbove: read("monitor.drowsy_eye_closed_above"),
    drowsyMs: read("monitor.drowsy_seconds") * 1000,
    settleMs: read("monitor.camera_covered_confirm_seconds") * 1000,
  };
}

/** The part of a MediaPipe `FaceLandmarkerResult` that is read. */
export interface LandmarkerResult {
  faceLandmarks: unknown[];
  faceBlendshapes?: { categories: { categoryName: string; score: number }[] }[];
  facialTransformationMatrixes?: { data: ArrayLike<number> }[];
}

export interface FaceReading {
  yawDeg: number;
  /** Positive when the head tips down. */
  pitchDeg: number;
  jawOpen: number;
  eyeBlinkLeft: number;
  eyeBlinkRight: number;
}

/** `face` is null when no face was found and absent when the frame was not analysed. */
export type Observation =
  { covered: true; ended?: boolean } | { covered: false; face?: FaceReading | null };

/** Population variance of the 8-bit grey levels of RGBA pixels. */
export function greyVariance(rgba: Uint8ClampedArray): number {
  const count = rgba.length / 4;
  let sum = 0;
  let squares = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const grey = 0.299 * rgba[i]! + 0.587 * rgba[i + 1]! + 0.114 * rgba[i + 2]!;
    sum += grey;
    squares += grey * grey;
  }
  return count === 0 ? 0 : squares / count - (sum / count) ** 2;
}

const degrees = (radians: number) => (radians * 180) / Math.PI;

/**
 * Head angles from MediaPipe's column-major face transformation matrix (x right, y up, z towards
 * the camera): the third column is where the nose points.
 */
export function headPose(matrix: ArrayLike<number>): { yawDeg: number; pitchDeg: number } {
  const x = matrix[8] ?? 0;
  const y = matrix[9] ?? 0;
  const z = matrix[10] ?? 1;
  return { yawDeg: degrees(Math.atan2(x, z)), pitchDeg: degrees(Math.atan2(-y, Math.hypot(x, z))) };
}

export function observeFrame(
  result: LandmarkerResult | null,
  variance: number,
  limits: CameraThresholds,
): Observation {
  // A covered camera shows no face either; it is one fact, not two.
  if (variance < limits.coveredVarianceBelow) return { covered: true };
  if (!result) return { covered: false };
  if (result.faceLandmarks.length === 0) return { covered: false, face: null };
  const shapes = result.faceBlendshapes?.[0]?.categories ?? [];
  const score = (name: string) => shapes.find((c) => c.categoryName === name)?.score ?? 0;
  return {
    covered: false,
    face: {
      ...headPose(result.facialTransformationMatrixes?.[0]?.data ?? []),
      jawOpen: score("jawOpen"),
      eyeBlinkLeft: score("eyeBlinkLeft"),
      eyeBlinkRight: score("eyeBlinkRight"),
    },
  };
}

/** The signals present on one frame, each with its confidence. */
function present(seen: Observation, limits: CameraThresholds): Map<Signal, number> {
  const found = new Map<Signal, number>();
  if (seen.covered) return found.set("camera_off", 1);
  const face = seen.face;
  if (face === undefined) return found;
  // The landmarker gives no score for an absent face, nor for a head angle.
  if (!face) return found.set("no_face", 1);
  if (Math.abs(face.yawDeg) > limits.yawDegrees) found.set("looking_away", 1);
  if (face.pitchDeg > limits.pitchDegrees) found.set("head_down", 1);
  if (face.jawOpen > limits.jawOpenAbove) found.set("yawn", face.jawOpen);
  const closed = Math.min(face.eyeBlinkLeft, face.eyeBlinkRight);
  if (closed > limits.eyeClosedAbove) found.set("drowsy", closed);
  return found;
}

interface Episode {
  startMs: number;
  confidence: number;
  reported: boolean;
  /** First frame without the condition, while the episode may still resume. */
  goneMs: number | null;
}

/**
 * Keeps the running episodes. An ongoing one is returned on every frame with the same start, a
 * finished one once with its end. How long a hard signal must last is decided by the server; a
 * cover and a flickering cut-off are settled here (ADR 0085).
 */
export function createEpisodeTracker(limits: CameraThresholds): {
  observe: (seen: Observation, atMs: number) => DetectedEvent[];
  interrupt: (atMs: number) => DetectedEvent[];
} {
  const open = new Map<Signal, Episode>();
  const iso = (ms: number) => new Date(ms).toISOString();
  const event = (type: Signal, episode: Episode): DetectedEvent => ({
    type,
    startedAt: iso(episode.startMs),
    confidence: episode.confidence,
  });

  /** How long the condition must have lasted to be reported. */
  const holdMs = (type: Signal, ended: boolean) => {
    // Closed eyes are a blink until they have lasted `drowsy_seconds`.
    if (type === "drowsy") return limits.drowsyMs;
    return type === "camera_off" && !ended ? limits.settleMs : 0;
  };

  const observe = (seen: Observation, atMs: number): DetectedEvent[] => {
    const found = present(seen, limits);
    const dark = seen.covered;
    const events: DetectedEvent[] = [];
    for (const [type, episode] of open) {
      if (found.has(type)) continue;
      if (!episode.reported) {
        open.delete(type);
        continue;
      }
      episode.goneMs ??= atMs;
      // A passing dark frame says nothing about the face; a lit frame with one ends `no_face`.
      const lingerMs = type === "no_face" && !dark ? 0 : limits.settleMs;
      if (atMs - episode.goneMs < lingerMs) events.push(event(type, episode));
      else {
        open.delete(type);
        events.push({ ...event(type, episode), endedAt: iso(episode.goneMs) });
      }
    }
    for (const [type, score] of found) {
      const episode = open.get(type) ?? {
        startMs: atMs,
        confidence: 0,
        reported: false,
        goneMs: null,
      };
      episode.goneMs = null;
      episode.confidence = Math.max(episode.confidence, score);
      open.set(type, episode);
      const ended = seen.covered && seen.ended === true;
      if (!episode.reported && atMs - episode.startMs < holdMs(type, ended)) continue;
      episode.reported = true;
      events.push(event(type, episode));
    }
    return events;
  };

  const interrupt = (atMs: number): DetectedEvent[] => {
    const events: DetectedEvent[] = [];
    for (const [type, episode] of open) {
      // One cover stays one episode, whatever the tab does meanwhile.
      if (type === "camera_off" && episode.reported) {
        episode.goneMs = null;
        continue;
      }
      open.delete(type);
      if (!episode.reported) continue;
      events.push({ ...event(type, episode), endedAt: iso(episode.goneMs ?? atMs) });
    }
    return events;
  };

  return { observe, interrupt };
}
