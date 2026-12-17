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
}

/** The registry defaults; the web app has no per-user settings read path yet. */
export function cameraThresholds(): CameraThresholds {
  return {
    coveredVarianceBelow: SETTINGS["monitor.camera_covered_variance_below"].default,
    yawDegrees: SETTINGS["monitor.looking_away_yaw_degrees"].default,
    pitchDegrees: SETTINGS["monitor.head_down_pitch_degrees"].default,
    jawOpenAbove: SETTINGS["monitor.yawn_jaw_open_above"].default,
    eyeClosedAbove: SETTINGS["monitor.drowsy_eye_closed_above"].default,
    drowsyMs: SETTINGS["monitor.drowsy_seconds"].default * 1000,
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

export type Observation = { covered: true } | { covered: false; face: FaceReading | null };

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
  result: LandmarkerResult,
  variance: number,
  limits: CameraThresholds,
): Observation {
  // A covered camera shows no face either; it is one fact, not two.
  if (variance < limits.coveredVarianceBelow) return { covered: true };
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
  // The landmarker gives no score for an absent face, nor for a head angle.
  if (!face) return found.set("no_face", 1);
  if (Math.abs(face.yawDeg) > limits.yawDegrees) found.set("looking_away", 1);
  if (face.pitchDeg > limits.pitchDegrees) found.set("head_down", 1);
  if (face.jawOpen > limits.jawOpenAbove) found.set("yawn", face.jawOpen);
  const closed = Math.min(face.eyeBlinkLeft, face.eyeBlinkRight);
  if (closed > limits.eyeClosedAbove) found.set("drowsy", closed);
  return found;
}

/**
 * Keeps the running episodes. An ongoing one is returned on every frame with the same start, a
 * finished one once with its end. How long a hard signal must last is decided by the server.
 */
export function createEpisodeTracker(limits: CameraThresholds): {
  observe: (seen: Observation, atMs: number) => DetectedEvent[];
  interrupt: (atMs: number) => DetectedEvent[];
} {
  const open = new Map<Signal, { startMs: number; confidence: number; reported: boolean }>();
  const iso = (ms: number) => new Date(ms).toISOString();

  const update = (found: Map<Signal, number>, atMs: number): DetectedEvent[] => {
    const events: DetectedEvent[] = [];
    for (const [type, episode] of open) {
      if (found.has(type)) continue;
      open.delete(type);
      if (!episode.reported) continue;
      const { startMs, confidence } = episode;
      events.push({ type, startedAt: iso(startMs), endedAt: iso(atMs), confidence });
    }
    for (const [type, score] of found) {
      const episode = open.get(type) ?? { startMs: atMs, confidence: 0, reported: false };
      episode.confidence = Math.max(episode.confidence, score);
      open.set(type, episode);
      // Closed eyes are a blink until they have lasted `drowsy_seconds`.
      if (type === "drowsy" && atMs - episode.startMs < limits.drowsyMs) continue;
      episode.reported = true;
      events.push({ type, startedAt: iso(episode.startMs), confidence: episode.confidence });
    }
    return events;
  };

  return {
    observe: (seen, atMs) => update(present(seen, limits), atMs),
    interrupt: (atMs) => update(new Map(), atMs),
  };
}
