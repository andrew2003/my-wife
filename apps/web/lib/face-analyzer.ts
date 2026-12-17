import type { Delegate, FrameAnalyzer } from "./camera-monitor";
import {
  cameraThresholds,
  createEpisodeTracker,
  greyVariance,
  observeFrame,
  type CameraThresholds,
  type LandmarkerResult,
} from "./camera-signals";

/**
 * MediaPipe face analysis on this device (spec 21, principle 5). The code and the model are served
 * by this origin and loaded on demand; a frame is read in memory and never copied out of it.
 */

export const MEDIAPIPE_WASM_PATH = "/mediapipe/wasm";
export const MEDIAPIPE_MODEL_PATH = "/mediapipe/face_landmarker.task";

/** Size of the thumbnail the covered-camera check reads; enough for a variance. */
const SAMPLE_WIDTH = 64;
const SAMPLE_HEIGHT = 48;

export interface Landmarker {
  detectForVideo(frame: never, timestampMs: number): LandmarkerResult;
  close(): void;
}

export interface DeviceAnalyzer extends FrameAnalyzer {
  /** Adds the face model; until then only an ended or covered camera is detected. */
  attach(landmarker: Landmarker): void;
  /** Analyses one frame and throws when there is none to analyse. */
  analysePreview(frame: unknown): void;
  close(): void;
}

interface VideoFrameSource {
  videoWidth: number;
  videoHeight: number;
  readyState?: number;
  srcObject?: unknown;
}

/** Creates on the chosen delegate, and on the CPU when the GPU cannot start. */
export async function createWithFallback<T>(
  delegate: Delegate,
  create: (delegate: Delegate) => Promise<T>,
): Promise<{ value: T; delegate: Delegate }> {
  if (delegate === "GPU") {
    try {
      return { value: await create("GPU"), delegate };
    } catch {
      // fall through to the CPU
    }
  }
  return { value: await create("CPU"), delegate: "CPU" };
}

/** `HTMLMediaElement.HAVE_CURRENT_DATA`: below it the video has no picture to read yet. */
const HAVE_CURRENT_DATA = 2;

function trackEnded(video: VideoFrameSource): boolean {
  const stream = video.srcObject as { getVideoTracks?: () => { readyState: string }[] } | null;
  const tracks = stream?.getVideoTracks?.();
  return tracks !== undefined && tracks.every((t) => t.readyState === "ended");
}

export function createDeviceAnalyzer(deps: {
  readVariance: (frame: unknown) => number;
  thresholds?: CameraThresholds;
}): DeviceAnalyzer {
  const limits = deps.thresholds ?? cameraThresholds();
  const tracker = createEpisodeTracker(limits);
  let model: Landmarker | null = null;
  let stamp = -1;
  let firstMs: number | null = null;

  const ready = (video: VideoFrameSource | null): video is VideoFrameSource =>
    Boolean(
      video &&
      video.videoWidth > 0 &&
      video.videoHeight > 0 &&
      (video.readyState ?? HAVE_CURRENT_DATA) >= HAVE_CURRENT_DATA,
    );

  const detect = (landmarker: Landmarker, video: VideoFrameSource, atMs: number) => {
    firstMs ??= atMs;
    // MediaPipe requires timestamps that only grow.
    stamp = Math.max(stamp + 1, atMs - firstMs);
    return landmarker.detectForVideo(video as never, stamp);
  };

  /** Null without a model or when inference fails: the face is then simply not judged. */
  const tryDetect = (video: VideoFrameSource, atMs: number) => {
    try {
      return model ? detect(model, video, atMs) : null;
    } catch {
      return null;
    }
  };

  return {
    analyze(frame, atMs) {
      const video = frame as VideoFrameSource | null;
      // An ended track keeps showing its last picture, so it is checked before the frame.
      if (video && trackEnded(video)) {
        return tracker.observe({ covered: true, ended: true }, atMs);
      }
      if (!ready(video)) return [];
      const variance = deps.readVariance(video);
      const covered = variance < limits.coveredVarianceBelow;
      const result = covered ? null : tryDetect(video, atMs);
      return tracker.observe(observeFrame(result, variance, limits), atMs);
    },
    interrupt: (atMs) => tracker.interrupt(atMs),
    attach(landmarker) {
      model = landmarker;
    },
    analysePreview(frame) {
      const video = frame as VideoFrameSource | null;
      if (!model || !ready(video)) throw new Error("no camera frame or model to analyse with");
      detect(model, video, 0);
    },
    close: () => model?.close(),
  };
}

/** Grey-level variance of a video frame, read from a small canvas that is never exported. */
export function canvasVariance(): (frame: unknown) => number {
  const canvas = document.createElement("canvas");
  canvas.width = SAMPLE_WIDTH;
  canvas.height = SAMPLE_HEIGHT;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("no 2d canvas");
  return (frame) => {
    context.drawImage(frame as CanvasImageSource, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
    return greyVariance(context.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT).data);
  };
}

/** The MediaPipe face landmarker. Rejects when the code or the model cannot be loaded. */
export async function loadFaceLandmarker(
  delegate: Delegate,
): Promise<{ landmarker: Landmarker; delegate: Delegate }> {
  const { FaceLandmarker, FilesetResolver } = await import("@mediapipe/tasks-vision");
  const files = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_PATH);
  const made = await createWithFallback(delegate, (chosen) =>
    FaceLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: MEDIAPIPE_MODEL_PATH, delegate: chosen },
      runningMode: "VIDEO",
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
    }),
  );
  return { landmarker: made.value as unknown as Landmarker, delegate: made.delegate };
}

/** An analyzer with its model already loaded. */
export async function loadDeviceAnalyzer(delegate: Delegate): Promise<DeviceAnalyzer> {
  const readVariance = canvasVariance();
  const analyzer = createDeviceAnalyzer({ readVariance });
  analyzer.attach((await loadFaceLandmarker(delegate)).landmarker);
  return analyzer;
}

/** For setup: loads, analyses one preview frame, and frees the model again. */
export function previewAnalyzer(
  delegate: Delegate,
  load: (delegate: Delegate) => Promise<DeviceAnalyzer> = loadDeviceAnalyzer,
): { analyze: (frame: unknown, atMs: number) => Promise<void> } {
  return {
    async analyze(frame) {
      const analyzer = await load(delegate);
      try {
        analyzer.analysePreview(frame);
      } finally {
        analyzer.close();
      }
    },
  };
}
