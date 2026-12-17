import { describe, expect, it } from "vitest";
import { SETTINGS } from "@my-wife/contracts";
import {
  cameraThresholds,
  createEpisodeTracker,
  greyVariance,
  headPose,
  observeFrame,
  type LandmarkerResult,
} from "../lib/camera-signals";

const T0 = Date.parse("2026-11-26T08:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const limits = cameraThresholds();

/** Column-major 4x4 head pose: yaw turns about the vertical axis, pitch > 0 looks down. */
function matrix(yawDeg: number, pitchDeg: number): number[] {
  const y = (yawDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  const forward = [Math.sin(y) * Math.cos(p), -Math.sin(p), Math.cos(y) * Math.cos(p)];
  return [1, 0, 0, 0, 0, 1, 0, 0, ...forward, 0, 0, 0, -40, 1];
}

function result(
  opts: { yaw?: number; pitch?: number; jaw?: number; blink?: [number, number] } = {},
): LandmarkerResult {
  const [l, r] = opts.blink ?? [0, 0];
  return {
    faceLandmarks: [[{ x: 0.5, y: 0.5, z: 0 }]],
    faceBlendshapes: [
      {
        categories: [
          { categoryName: "jawOpen", score: opts.jaw ?? 0 },
          { categoryName: "eyeBlinkLeft", score: l },
          { categoryName: "eyeBlinkRight", score: r },
        ],
      },
    ],
    facialTransformationMatrixes: [{ data: matrix(opts.yaw ?? 0, opts.pitch ?? 0) }],
  };
}
const NO_FACE: LandmarkerResult = { faceLandmarks: [] };
const LIT = 500;

const signals = (res: LandmarkerResult, variance = LIT) =>
  createEpisodeTracker(limits)
    .observe(observeFrame(res, variance, limits), T0)
    .map((e) => [e.type, e.confidence]);

describe("thresholds", () => {
  it("come from the settings registry", () => {
    expect(limits).toEqual({
      coveredVarianceBelow: SETTINGS["monitor.camera_covered_variance_below"].default,
      yawDegrees: SETTINGS["monitor.looking_away_yaw_degrees"].default,
      pitchDegrees: SETTINGS["monitor.head_down_pitch_degrees"].default,
      jawOpenAbove: SETTINGS["monitor.yawn_jaw_open_above"].default,
      eyeClosedAbove: SETTINGS["monitor.drowsy_eye_closed_above"].default,
      drowsyMs: SETTINGS["monitor.drowsy_seconds"].default * 1000,
    });
  });
});

describe("frame measurements", () => {
  it("measures the variance of the grey levels", () => {
    expect(greyVariance(new Uint8ClampedArray([9, 9, 9, 255, 9, 9, 9, 255]))).toBeCloseTo(0);
    expect(greyVariance(new Uint8ClampedArray([0, 0, 0, 255, 200, 200, 200, 255]))).toBeCloseTo(
      10_000,
    );
  });
  it("reads yaw and pitch from the head pose", () => {
    expect(headPose(matrix(40, 0)).yawDeg).toBeCloseTo(40);
    expect(headPose(matrix(-40, 0)).yawDeg).toBeCloseTo(-40);
    expect(headPose(matrix(0, 25)).pitchDeg).toBeCloseTo(25);
  });
});

describe("mapping a frame to signals", () => {
  const { yawDegrees: yaw, pitchDegrees: pitch, jawOpenAbove: jaw } = limits;
  it.each([
    ["a frontal face", result(), []],
    ["turned left past the limit", result({ yaw: yaw + 1 }), [["looking_away", 1]]],
    ["turned right past the limit", result({ yaw: -yaw - 1 }), [["looking_away", 1]]],
    ["turned within the limit", result({ yaw: yaw - 1 }), []],
    ["head down", result({ pitch: pitch + 1 }), [["head_down", 1]]],
    ["head up", result({ pitch: -pitch - 1 }), []],
    ["yawning", result({ jaw: jaw + 0.1 }), [["yawn", jaw + 0.1]]],
    ["mouth slightly open", result({ jaw: jaw - 0.1 }), []],
    ["no face", NO_FACE, [["no_face", 1]]],
  ])("%s", (_name, res, expected) => {
    expect(signals(res)).toEqual(expected);
  });

  it("reports a covered frame as camera_off only, not as a missing face", () => {
    expect(signals(NO_FACE, limits.coveredVarianceBelow - 1)).toEqual([["camera_off", 1]]);
    expect(signals(NO_FACE, limits.coveredVarianceBelow)).toEqual([["no_face", 1]]);
  });
});

describe("episodes", () => {
  const obs = (res: LandmarkerResult, variance = LIT) => observeFrame(res, variance, limits);

  it("opens, resends with the same start, and closes a no_face episode once", () => {
    const tracker = createEpisodeTracker(limits);
    const open = { type: "no_face", startedAt: iso(T0), confidence: 1 };
    // Reported from the first frame: the server applies `monitor.no_face_seconds`.
    expect(tracker.observe(obs(NO_FACE), T0)).toEqual([open]);
    expect(tracker.observe(obs(NO_FACE), T0 + 20_000)).toEqual([open]);
    expect(tracker.observe(obs(result()), T0 + 45_000)).toEqual([
      { ...open, endedAt: iso(T0 + 45_000) },
    ]);
    expect(tracker.observe(obs(result()), T0 + 46_000)).toEqual([]);
  });

  it("reports drowsy only once both eyes stayed closed for drowsy_seconds", () => {
    const tracker = createEpisodeTracker(limits);
    const closed = obs(result({ blink: [0.9, 0.8] }));
    expect(tracker.observe(closed, T0)).toEqual([]);
    expect(tracker.observe(closed, T0 + limits.drowsyMs - 1)).toEqual([]);
    expect(tracker.observe(closed, T0 + limits.drowsyMs)).toEqual([
      { type: "drowsy", startedAt: iso(T0), confidence: 0.8 },
    ]);
  });

  it("ignores a blink and a single closed eye", () => {
    const tracker = createEpisodeTracker(limits);
    expect(tracker.observe(obs(result({ blink: [0.9, 0.9] })), T0)).toEqual([]);
    expect(tracker.observe(obs(result()), T0 + 300)).toEqual([]);
    const wink = obs(result({ blink: [0.9, 0.1] }));
    tracker.observe(wink, T0 + 1000);
    expect(tracker.observe(wink, T0 + 1000 + limits.drowsyMs)).toEqual([]);
  });

  it("closes every open episode when interrupted", () => {
    const tracker = createEpisodeTracker(limits);
    tracker.observe(obs(NO_FACE), T0);
    expect(tracker.interrupt(T0 + 5000)).toEqual([
      { type: "no_face", startedAt: iso(T0), endedAt: iso(T0 + 5000), confidence: 1 },
    ]);
    expect(tracker.interrupt(T0 + 6000)).toEqual([]);
  });
});
