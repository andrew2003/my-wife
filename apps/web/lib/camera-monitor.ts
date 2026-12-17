import { HeartbeatRequestSchema, SETTINGS, type Signal } from "@my-wife/contracts";
import { systemClock, workerTickerEvery, type Clock, type Ticker } from "./countdown";

/**
 * Focus monitoring in the browser (spec 21, principle 5). Frames are analysed here and never
 * leave this module: the only thing sent to the server is a heartbeat with filtered events.
 */

export type Delegate = "CPU" | "GPU";

/** CPU unless WebGL exists; `forced: "cpu"` (CAMERA_ANALYSIS_DELEGATE) always wins. */
export function selectDelegate(opts: { webglAvailable: boolean; forced?: string }): Delegate {
  if (opts.forced?.toLowerCase() === "cpu") return "CPU";
  return opts.webglAvailable ? "GPU" : "CPU";
}

/** True when a WebGL context can be created. `makeCanvas` is injectable for tests. */
export function detectWebgl(
  makeCanvas: () => { getContext: (id: string) => unknown } = () =>
    document.createElement("canvas"),
): boolean {
  try {
    const canvas = makeCanvas();
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

/** A filtered result of analysis: type, timestamps and confidence. Never pixels. */
export interface DetectedEvent {
  type: Signal;
  startedAt: string;
  endedAt?: string;
  confidence: number;
}

/** Local frame analyser (MediaPipe in production). Frames stay inside it. */
export interface FrameAnalyzer {
  /** The episodes still running, and those that ended on this frame. */
  analyze(frame: unknown, atMs: number): DetectedEvent[];
  /** Ends every running episode: nothing is analysed from now on for a while. */
  interrupt?(atMs: number): DetectedEvent[];
}

const episodeKey = (event: DetectedEvent) => `${event.type}|${event.startedAt}`;

/** Returns the events of episodes not met before, and remembers them in `seen`. */
export function newEpisodes(seen: Set<string>, events: DetectedEvent[]): DetectedEvent[] {
  return events.filter((event) => {
    const key = episodeKey(event);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Runs `start` unless it is already running or has run: a second monitor would keep the camera
 * and its heartbeats with nothing left to stop it. A failed start can be tried again.
 */
export async function startOnce(
  guard: { current: boolean },
  start: () => Promise<void>,
): Promise<void> {
  if (guard.current) return;
  guard.current = true;
  try {
    await start();
  } catch (error) {
    guard.current = false;
    throw error;
  }
}

export type HeartbeatSender = (jsonBody: string) => Promise<unknown>;

export interface CameraMonitorOptions {
  sessionId: string;
  /** `monitor.heartbeat_interval_seconds`. */
  heartbeatEverySeconds: number;
  grabFrame: () => unknown;
  analyzer: FrameAnalyzer;
  send: HeartbeatSender;
  clock?: Clock;
  /** `monitor.camera_fps`. */
  framesPerSecond?: number;
  /** Runs in a Web Worker by default so a hidden tab keeps beating. */
  tickerFor?: (periodMs: number) => Ticker;
  ticker?: Ticker;
  /** True during a break or pause, when nothing is analysed (spec 21 section 4). */
  isPaused?: () => boolean;
  /** Subscribe to tab visibility changes; returns an unsubscribe function. */
  onVisibility?: (cb: (hidden: boolean) => void) => () => void;
}

export function createCameraMonitor(opts: CameraMonitorOptions): {
  start: () => void;
  stop: () => void;
} {
  const clock = opts.clock ?? systemClock;
  const fps = opts.framesPerSecond ?? SETTINGS["monitor.camera_fps"].default;
  const ticker = opts.ticker ?? (opts.tickerFor ?? workerTickerEvery)(Math.round(1000 / fps));
  let stopTicker: (() => void) | null = null;
  let stopVisibility: (() => void) | null = null;
  // One entry per episode: a later frame replaces what an earlier one said about it.
  const pending = new Map<string, DetectedEvent>();
  let lastSentMs = 0;
  let hiddenSinceMs: number | null = null;

  const iso = (ms: number) => new Date(ms).toISOString();

  const add = (events: DetectedEvent[]) => {
    for (const event of events) pending.set(episodeKey(event), event);
  };

  const flush = (nowMs: number) => {
    lastSentMs = nowMs;
    const body = HeartbeatRequestSchema.parse({
      sessionId: opts.sessionId,
      sentAt: iso(nowMs),
      events: [...pending.values()],
    });
    pending.clear();
    // Fire and forget: a failed send is simply followed by the next heartbeat.
    void opts.send(JSON.stringify(body)).catch(() => undefined);
  };

  const tick = () => {
    const nowMs = clock.now();
    // A hidden tab cannot be analysed; the heartbeat still goes out from the worker timer.
    try {
      if (opts.isPaused?.()) add(opts.analyzer.interrupt?.(nowMs) ?? []);
      else if (hiddenSinceMs === null) add(opts.analyzer.analyze(opts.grabFrame(), nowMs));
    } catch {
      // A frame that cannot be analysed must not stop the heartbeat.
    }
    if (nowMs - lastSentMs >= opts.heartbeatEverySeconds * 1000) flush(nowMs);
  };

  return {
    start() {
      lastSentMs = clock.now();
      stopVisibility =
        opts.onVisibility?.((hidden) => {
          const nowMs = clock.now();
          if (hidden) {
            add(opts.analyzer.interrupt?.(nowMs) ?? []);
            hiddenSinceMs = nowMs;
          } else if (hiddenSinceMs !== null) {
            add([
              {
                type: "tab_away",
                startedAt: iso(hiddenSinceMs),
                endedAt: iso(nowMs),
                confidence: 1,
              },
            ]);
            hiddenSinceMs = null;
          }
        }) ?? null;
      stopTicker = ticker(tick);
    },
    stop() {
      stopTicker?.();
      stopVisibility?.();
      stopTicker = null;
      stopVisibility = null;
    },
  };
}

/** Real sender: strict JSON to the gateway. The body is a string, never an image or binary. */
export function httpHeartbeatSender(doFetch: typeof fetch = fetch): HeartbeatSender {
  return (jsonBody) =>
    doFetch("/api/monitor/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: jsonBody,
    });
}

export function documentVisibility(cb: (hidden: boolean) => void): () => void {
  const handler = () => cb(document.visibilityState === "hidden");
  document.addEventListener("visibilitychange", handler);
  return () => document.removeEventListener("visibilitychange", handler);
}
