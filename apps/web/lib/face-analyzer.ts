import type { Delegate, FrameAnalyzer } from "./camera-monitor";
import {
  cameraThresholds,
  createEpisodeTracker,
  greyVariance,
  observeFrame,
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
  delegate: Delegate;
  /** Analyses one frame and throws when there is none to analyse. */
  analysePreview(frame: unknown): void;
  close(): void;
}

interface VideoFrameSource {
  videoWidth: number;
  videoHeight: number;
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

function trackEnded(video: VideoFrameSource): boolean {
  const stream = video.srcObject as { getVideoTracks?: () => { readyState: string }[] } | null;
  const tracks = stream?.getVideoTracks?.();
  return tracks !== undefined && tracks.every((t) => t.readyState === "ended");
}

export function createDeviceAnalyzer(deps: {
  landmarker: Landmarker;
  readVariance: (frame: unknown) => number;
  delegate: Delegate;
}): DeviceAnalyzer {
  const limits = cameraThresholds();
  const tracker = createEpisodeTracker(limits);
  let stamp = -1;
  let firstMs: number | null = null;

  const ready = (video: VideoFrameSource | null): video is VideoFrameSource =>
    Boolean(video && video.videoWidth > 0 && video.videoHeight > 0);

  const detect = (video: VideoFrameSource, atMs: number) => {
    firstMs ??= atMs;
    // MediaPipe requires timestamps that only grow.
    stamp = Math.max(stamp + 1, atMs - firstMs);
    return deps.landmarker.detectForVideo(video as never, stamp);
  };

  return {
    delegate: deps.delegate,
    analyze(frame, atMs) {
      const video = frame as VideoFrameSource | null;
      // An ended track keeps showing its last picture, so it is checked before the frame.
      if (video && trackEnded(video)) return tracker.observe({ covered: true }, atMs);
      if (!ready(video)) return [];
      const variance = deps.readVariance(video);
      return tracker.observe(observeFrame(detect(video, atMs), variance, limits), atMs);
    },
    interrupt: (atMs) => tracker.interrupt(atMs),
    analysePreview(frame) {
      const video = frame as VideoFrameSource | null;
      if (!ready(video)) throw new Error("no camera frame to analyse");
      detect(video, 0);
    },
    close: () => deps.landmarker.close(),
  };
}

/** Grey-level variance of a video frame, read from a small canvas that is never exported. */
function canvasVariance(): (frame: unknown) => number {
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

/** The MediaPipe analyser of this device. Rejects when the code or the model cannot be loaded. */
export async function loadDeviceAnalyzer(delegate: Delegate): Promise<DeviceAnalyzer> {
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
  return createDeviceAnalyzer({
    landmarker: made.value as unknown as Landmarker,
    readVariance: canvasVariance(),
    delegate: made.delegate,
  });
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
