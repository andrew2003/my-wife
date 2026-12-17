import { describe, expect, it } from "vitest";
import { HeartbeatRequestSchema, SETTINGS } from "@my-wife/contracts";
import { createCameraMonitor, newEpisodes, type DetectedEvent } from "../lib/camera-monitor";
import { cameraThresholds, createEpisodeTracker, observeFrame } from "../lib/camera-signals";

const SESSION = "0190a0a0-0000-7000-8000-000000000001";
const T0 = Date.parse("2026-11-26T08:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const limits = cameraThresholds();

/** A monitor over the real episode tracker with a face that can be taken away. */
function harness() {
  let now = T0;
  let tick: () => void = () => undefined;
  let visibility: (hidden: boolean) => void = () => undefined;
  const sent: string[] = [];
  const periods: number[] = [];
  const state = { face: true, paused: false, analysed: 0, fail: false };
  const tracker = createEpisodeTracker(limits);
  createCameraMonitor({
    sessionId: SESSION,
    heartbeatEverySeconds: 10,
    clock: { now: () => now },
    tickerFor: (periodMs) => {
      periods.push(periodMs);
      return (fn) => ((tick = fn), () => undefined);
    },
    onVisibility: (cb) => ((visibility = cb), () => undefined),
    isPaused: () => state.paused,
    grabFrame: () => ({}),
    analyzer: {
      analyze: (_frame, atMs) => {
        if (state.fail) throw new Error("landmarker failed");
        state.analysed++;
        const faces = state.face ? [[{}]] : [];
        return tracker.observe(observeFrame({ faceLandmarks: faces }, 500, limits), atMs);
      },
      interrupt: (atMs) => tracker.interrupt(atMs),
    },
    send: async (body) => void sent.push(body),
  }).start();
  return {
    state,
    sent,
    periods,
    hide: (hidden: boolean) => visibility(hidden),
    advance(seconds: number) {
      for (let i = 0; i < seconds; i++) {
        now += 1000;
        tick();
      }
    },
    events: (i: number): DetectedEvent[] =>
      HeartbeatRequestSchema.parse(JSON.parse(sent[i]!)).events as DetectedEvent[],
  };
}

describe("camera monitor with episodes", () => {
  it("analyses at monitor.camera_fps", () => {
    expect(harness().periods).toEqual([Math.round(1000 / SETTINGS["monitor.camera_fps"].default)]);
  });

  it("sends an ongoing episode once per heartbeat with the same start, then its end", () => {
    const h = harness();
    h.state.face = false;
    h.advance(20);
    h.state.face = true;
    h.advance(10);
    const open = { type: "no_face", startedAt: iso(T0 + 1000), confidence: 1 };
    expect(h.events(0)).toEqual([open]);
    expect(h.events(1)).toEqual([open]);
    expect(h.events(2)).toEqual([{ ...open, endedAt: iso(T0 + 21_000) }]);
  });

  it("analyses nothing while hidden and ends the open episode when the tab hides", () => {
    const h = harness();
    h.state.face = false;
    h.advance(3);
    h.hide(true);
    const before = h.state.analysed;
    h.advance(20);
    expect(h.state.analysed).toBe(before);
    expect(h.events(0)).toEqual([
      { type: "no_face", startedAt: iso(T0 + 1000), endedAt: iso(T0 + 3000), confidence: 1 },
    ]);
    expect(h.events(1)).toEqual([]);
  });

  it("analyses nothing during a break and keeps heartbeating", () => {
    const h = harness();
    h.state.face = false;
    h.advance(3);
    h.state.paused = true;
    const before = h.state.analysed;
    h.advance(20);
    expect(h.state.analysed).toBe(before);
    expect(h.sent).toHaveLength(2);
    expect(h.events(0)[0]?.endedAt).toBe(iso(T0 + 4000));
    expect(h.events(1)).toEqual([]);
  });

  it("keeps heartbeating when analysing a frame fails", () => {
    const h = harness();
    h.state.fail = true;
    h.advance(10);
    expect(h.sent).toHaveLength(1);
  });
});

describe("newEpisodes", () => {
  it("counts each episode once, however often it is resent", () => {
    const seen = new Set<string>();
    const open: DetectedEvent = { type: "no_face", startedAt: iso(T0), confidence: 1 };
    expect(newEpisodes(seen, [open])).toEqual([open]);
    expect(newEpisodes(seen, [open])).toEqual([]);
    expect(newEpisodes(seen, [{ ...open, endedAt: iso(T0 + 1000) }])).toEqual([]);
  });
});
