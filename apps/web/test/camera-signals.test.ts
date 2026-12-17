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

/** The signals reported once the same frame has been seen for the settle time. */
const signals = (res: LandmarkerResult, variance = LIT) => {
  const tracker = createEpisodeTracker(limits);
  const seen = observeFrame(res, variance, limits);
  tracker.observe(seen, T0);
  return tracker.observe(seen, T0 + limits.settleMs).map((e) => [e.type, e.confidence]);
};

describe("thresholds", () => {
  it("come from the settings registry", () => {
    expect(limits).toEqual({
      coveredVarianceBelow: SETTINGS["monitor.camera_covered_variance_below"].default,
      yawDegrees: SETTINGS["monitor.looking_away_yaw_degrees"].default,
      pitchDegrees: SETTINGS["monitor.head_down_pitch_degrees"].default,
      jawOpenAbove: SETTINGS["monitor.yawn_jaw_open_above"].default,
      eyeClosedAbove: SETTINGS["monitor.drowsy_eye_closed_above"].default,
      drowsyMs: SETTINGS["monitor.drowsy_seconds"].default * 1000,
      settleMs: SETTINGS["monitor.camera_covered_confirm_seconds"].default * 1000,
    });
  });

  it("take the user's value, and the default for a missing or invalid one", () => {
    const own = cameraThresholds({
      "monitor.looking_away_yaw_degrees": 50,
      "monitor.camera_covered_confirm_seconds": 8,
      "monitor.yawn_jaw_open_above": 7,
    });
    expect(own.yawDegrees).toBe(50);
    expect(own.settleMs).toBe(8000);
    expect(own.jawOpenAbove).toBe(limits.jawOpenAbove);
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

describe("covered camera", () => {
  const { settleMs } = limits;
  const dark = observeFrame(null, 0, limits);
  const lit = observeFrame(result(), LIT, limits);
  const absent = observeFrame(NO_FACE, LIT, limits);
  const off = { type: "camera_off", startedAt: iso(T0), confidence: 1 };

  it("ignores dark frames that do not persist, such as a black first frame", () => {
    const tracker = createEpisodeTracker(limits);
    expect(tracker.observe(dark, T0)).toEqual([]);
    expect(tracker.observe(dark, T0 + settleMs - 1)).toEqual([]);
    expect(tracker.observe(lit, T0 + settleMs)).toEqual([]);
    expect(tracker.observe(dark, T0 + 2 * settleMs)).toEqual([]);
  });

  it("reports a persisting cover from its first dark frame", () => {
    const tracker = createEpisodeTracker(limits);
    tracker.observe(dark, T0);
    expect(tracker.observe(dark, T0 + settleMs)).toEqual([off]);
  });

  it("reports an ended track at once", () => {
    const tracker = createEpisodeTracker(limits);
    expect(tracker.observe({ covered: true, ended: true }, T0)).toEqual([off]);
  });

  it("stays one episode while the frame crosses the threshold, and ends once lit", () => {
    const tracker = createEpisodeTracker(limits);
    tracker.observe(dark, T0);
    tracker.observe(dark, T0 + settleMs);
    let at = T0 + settleMs;
    for (const seen of [lit, dark, lit, dark]) {
      at += settleMs - 1;
      expect(tracker.observe(seen, at)).toEqual([off]);
    }
    expect(tracker.observe(lit, at + 1000)).toEqual([off]);
    expect(tracker.observe(lit, at + 1000 + settleMs)).toEqual([
      { ...off, endedAt: iso(at + 1000) },
    ]);
  });

  it("keeps the same start across a hidden tab or a pause", () => {
    const tracker = createEpisodeTracker(limits);
    tracker.observe(dark, T0);
    tracker.observe(dark, T0 + settleMs);
    expect(tracker.interrupt(T0 + 5000)).toEqual([]);
    expect(tracker.interrupt(T0 + 6000)).toEqual([]);
    expect(tracker.observe(dark, T0 + 600_000)).toEqual([off]);
  });

  it("forgets an unconfirmed dark frame when interrupted", () => {
    const tracker = createEpisodeTracker(limits);
    tracker.observe(dark, T0);
    tracker.interrupt(T0 + 100);
    expect(tracker.observe(dark, T0 + 600_000)).toEqual([]);
  });

  it("does not split a no_face episode on a passing dark frame, and ends it on a cover", () => {
    const tracker = createEpisodeTracker(limits);
    const open = { type: "no_face", startedAt: iso(T0), confidence: 1 };
    tracker.observe(absent, T0);
    expect(tracker.observe(dark, T0 + 1000)).toEqual([open]);
    expect(tracker.observe(absent, T0 + 1300)).toEqual([open]);
    tracker.observe(dark, T0 + 2000);
    expect(tracker.observe(dark, T0 + 2000 + settleMs)).toEqual([
      { ...open, endedAt: iso(T0 + 2000) },
      { type: "camera_off", startedAt: iso(T0 + 2000), confidence: 1 },
    ]);
  });
});

describe("soft signals around a cut-off", () => {
  const turned = observeFrame(result({ yaw: limits.yawDegrees + 1 }), LIT, limits);
  const facing = observeFrame(result({ yaw: limits.yawDegrees - 1 }), LIT, limits);
  const open = { type: "looking_away", startedAt: iso(T0), confidence: 1 };

  it("merges gaps shorter than the settle time into one episode", () => {
    const tracker = createEpisodeTracker(limits);
    for (let i = 0; i < 10; i++) {
      expect(tracker.observe(i % 2 ? facing : turned, T0 + i * 333)).toEqual([open]);
    }
    tracker.observe(facing, T0 + 4000);
    expect(tracker.observe(facing, T0 + 4000 + limits.settleMs)).toEqual([
      { ...open, endedAt: iso(T0 + 2997) },
    ]);
  });

  it("does not add up separate blinks into drowsiness", () => {
    const tracker = createEpisodeTracker(limits);
    const closed = observeFrame(result({ blink: [0.9, 0.9] }), LIT, limits);
    const eyesOpen = observeFrame(result(), LIT, limits);
    for (let at = T0; at < T0 + 3 * limits.drowsyMs; at += 1000) {
      expect(tracker.observe(closed, at)).toEqual([]);
      expect(tracker.observe(eyesOpen, at + 300)).toEqual([]);
    }
  });
});
