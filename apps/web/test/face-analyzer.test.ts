import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { cameraThresholds, type LandmarkerResult } from "../lib/camera-signals";
import {
  MEDIAPIPE_MODEL_PATH,
  MEDIAPIPE_WASM_PATH,
  createDeviceAnalyzer,
  createWithFallback,
  previewAnalyzer,
  type DeviceAnalyzer,
} from "../lib/face-analyzer";

const T0 = Date.parse("2026-11-26T08:00:00.000Z");
const NO_FACE: LandmarkerResult = { faceLandmarks: [] };

function video(opts: { ended?: boolean; width?: number } = {}): {
  videoWidth: number;
  videoHeight: number;
  readyState?: number;
  srcObject: unknown;
} {
  const track = { readyState: opts.ended ? "ended" : "live" };
  return {
    videoWidth: opts.width ?? 640,
    videoHeight: 480,
    srcObject: { getVideoTracks: () => [track] },
  };
}

const LIMITS = cameraThresholds();

function harness(variance = 500, options: { model?: boolean; fails?: boolean } = {}) {
  const stamps: number[] = [];
  const close = vi.fn();
  const landmarker = {
    detectForVideo: (_frame: never, atMs: number) => {
      stamps.push(atMs);
      if (options.fails) throw new Error("inference failed");
      return NO_FACE;
    },
    close,
  };
  const analyzer = createDeviceAnalyzer({ readVariance: () => variance, thresholds: LIMITS });
  if (options.model !== false) analyzer.attach(landmarker);
  const covered = (frame = video()) => {
    analyzer.analyze(frame, T0);
    return analyzer.analyze(frame, T0 + LIMITS.settleMs).map((e) => e.type);
  };
  return { analyzer, stamps, close, covered };
}

describe("CPU fallback", () => {
  it("retries on the CPU when the GPU landmarker cannot start", async () => {
    const tried: string[] = [];
    const made = await createWithFallback("GPU", async (delegate) => {
      tried.push(delegate);
      if (delegate === "GPU") throw new Error("no WebGL");
      return "landmarker";
    });
    expect(tried).toEqual(["GPU", "CPU"]);
    expect(made).toEqual({ value: "landmarker", delegate: "CPU" });
  });

  it("does not try the GPU when the CPU was selected, and reports a CPU failure", async () => {
    const tried: string[] = [];
    await expect(
      createWithFallback("CPU", async (delegate) => {
        tried.push(delegate);
        throw new Error("model missing");
      }),
    ).rejects.toThrow("model missing");
    expect(tried).toEqual(["CPU"]);
  });
});

describe("device analyzer", () => {
  it("runs the landmarker on a video frame with strictly increasing timestamps", () => {
    const h = harness();
    expect(h.analyzer.analyze(video(), T0).map((e) => e.type)).toEqual(["no_face"]);
    h.analyzer.analyze(video(), T0);
    expect(h.stamps).toHaveLength(2);
    expect(h.stamps[1]!).toBeGreaterThan(h.stamps[0]!);
  });

  it("reports camera_off when the track has ended, without analysing the frame", () => {
    const h = harness();
    const found = h.analyzer.analyze(video({ ended: true }), T0);
    expect(found.map((e) => e.type)).toEqual(["camera_off"]);
    expect(h.stamps).toHaveLength(0);
  });

  it("reports camera_off for a frame that stays covered", () => {
    expect(harness(1).covered()).toEqual(["camera_off"]);
  });

  it.each([
    ["without a model", { model: false }],
    ["when inference fails", { fails: true }],
  ])("still reports an ended or covered camera %s", (_name, options) => {
    expect(harness(1, options).covered()).toEqual(["camera_off"]);
    const ended = harness(500, options).analyzer.analyze(video({ ended: true }), T0);
    expect(ended.map((e) => e.type)).toEqual(["camera_off"]);
  });

  it("reports no face signal without a model, and no preview check passes", () => {
    const h = harness(500, { model: false });
    expect(h.covered()).toEqual([]);
    expect(() => h.analyzer.analysePreview(video())).toThrow();
  });

  it("skips a video that has no current frame yet", () => {
    const h = harness(1);
    expect(h.covered({ ...video(), readyState: 1 })).toEqual([]);
  });

  it("waits for a frame, and the preview check fails without one", () => {
    const h = harness();
    expect(h.analyzer.analyze(video({ width: 0 }), T0)).toEqual([]);
    expect(() => h.analyzer.analysePreview(video({ width: 0 }))).toThrow();
    expect(h.stamps).toHaveLength(0);
  });

  it("closes the landmarker", () => {
    const h = harness();
    h.analyzer.close();
    expect(h.close).toHaveBeenCalled();
  });
});

describe("setup preview", () => {
  it("loads the analyzer, analyses one frame and closes it", async () => {
    const h = harness();
    const load = vi.fn(async (): Promise<DeviceAnalyzer> => h.analyzer);
    await previewAnalyzer("CPU", load).analyze(video(), T0);
    expect(load).toHaveBeenCalledWith("CPU");
    expect(h.stamps).toHaveLength(1);
    expect(h.close).toHaveBeenCalled();
  });

  it("fails when the model cannot be loaded", async () => {
    const preview = previewAnalyzer("CPU", async () => {
      throw new Error("model missing");
    });
    await expect(preview.analyze(video(), T0)).rejects.toThrow("model missing");
  });
});

describe("assets and storage", () => {
  const web = new URL("../", import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, web), "latin1");

  it("loads the model and the wasm from this origin only", () => {
    expect(MEDIAPIPE_WASM_PATH).toMatch(/^\/mediapipe\//);
    expect(MEDIAPIPE_MODEL_PATH).toMatch(/^\/mediapipe\//);
  });

  it("ships a MediaPipe build without usage logging to another origin", () => {
    const base = "node_modules/@mediapipe/tasks-vision/";
    const files = [
      "vision_bundle.mjs",
      ...readdirSync(new URL(`${base}wasm`, web)).map((f) => `wasm/${f}`),
    ];
    for (const file of files) {
      expect(read(base + file), file).not.toMatch(
        /odml\.pa\.googleapis|play\.googleapis|google-analytics/,
      );
    }
  });

  it("pins the MediaPipe version exactly", () => {
    const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["@mediapipe/tasks-vision"]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it.each(["camera-signals.ts", "camera-settings.ts", "face-analyzer.ts", "camera-monitor.ts"])(
    "%s never serialises or stores a frame",
    (file) => {
      expect(read(`lib/${file}`)).not.toMatch(
        /toDataURL|toBlob|convertToBlob|new Blob|localStorage|sessionStorage|indexedDB|MediaRecorder|captureStream/,
      );
    },
  );
});
