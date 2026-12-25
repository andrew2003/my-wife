"use client";

import { useEffect, useRef, useState } from "react";
import {
  createCameraMonitor,
  detectWebgl,
  documentVisibility,
  httpHeartbeatSender,
  selectDelegate,
  type Delegate,
  type DetectedEvent,
  newEpisodes,
  startOnce,
} from "../lib/camera-monitor";
import { loadCameraSettings } from "../lib/camera-settings";
import { canvasVariance, createDeviceAnalyzer, loadFaceLandmarker } from "../lib/face-analyzer";
import { createFrameGuardedFetch } from "../lib/frame-guard";
import { translate, type Locale } from "../lib/i18n";

/** Presence is shown only while the face model is attached; without it nothing measures it. */
export function MonitorStatus(props: {
  locale: Locale;
  /** Set once the model has been attached. */
  delegate: Delegate | null;
  unavailable: boolean;
  presence: "present" | "away";
}) {
  const { locale, delegate, unavailable, presence } = props;
  return (
    <p data-testid="monitor-status">
      {translate(locale, "monitor.running")}{" "}
      {delegate && translate(locale, "monitor.delegate", { delegate })}{" "}
      {delegate && !unavailable && (
        <span data-testid="presence-status" role="status">
          {translate(locale, `monitor.presence.${presence}`)}
        </span>
      )}
    </p>
  );
}

export function CameraMonitor(props: {
  locale: Locale;
  sessionId: string;
  forcedDelegate?: string;
  /** `monitor.heartbeat_interval_seconds`, supplied by the page. */
  heartbeatEverySeconds: number;
  /** True during a break or pause; nothing is analysed then. */
  paused?: boolean;
  /** Filtered events found on this device (never pixels), for counts on the screen. */
  onEvents?: (events: DetectedEvent[]) => void;
  /**
   * The focus screen draws the frame and the status itself: the camera starts on mount, the video
   * is shown when it runs, and the state is reported through `onState` and `onHeartbeat`.
   */
  embedded?: boolean;
  onState?: (state: {
    running: boolean;
    modelReady: boolean;
    presence: "present" | "away";
  }) => void;
  /** Whether the last heartbeat reached the server. */
  onHeartbeat?: (ok: boolean) => void;
}) {
  const { locale, sessionId, forcedDelegate, heartbeatEverySeconds, onEvents } = props;
  const { embedded, onState, onHeartbeat } = props;
  const video = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<"idle" | "running" | "denied">("idle");
  const [delegate, setDelegate] = useState<Delegate | null>(null);
  const [presence, setPresence] = useState<"present" | "away">("present");
  const [unavailable, setUnavailable] = useState(false);
  const paused = useRef(false);
  paused.current = props.paused ?? false;
  const release = useRef<(() => void) | null>(null);
  const mounted = useRef(true);
  const starting = useRef(false);

  useEffect(() => {
    onState?.({
      running: state === "running",
      modelReady: delegate !== null && !unavailable,
      presence,
    });
  }, [state, delegate, unavailable, presence]);

  useEffect(() => {
    if (embedded) void startOnce(starting, start);
  }, [embedded]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      release.current?.();
      release.current = null;
    };
  }, []);

  async function start() {
    try {
      const settings = await loadCameraSettings();
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      const stopTracks = () => stream.getTracks().forEach((track) => track.stop());
      if (!mounted.current) return stopTracks();
      release.current = stopTracks;
      if (video.current) {
        video.current.srcObject = stream;
        await video.current.play();
      }
      // A break may have taken the camera off the screen while the video was starting.
      if (!mounted.current) return stopTracks();
      // Covered and ended cameras are detected from the start; the face model joins when loaded.
      const analyzer = createDeviceAnalyzer({
        readVariance: canvasVariance(),
        thresholds: settings.thresholds,
      });
      let stopped = false;
      const seen = new Set<string>();
      const monitor = createCameraMonitor({
        sessionId,
        heartbeatEverySeconds,
        framesPerSecond: settings.framesPerSecond,
        // The frame stays in the page; only the analyser sees it.
        grabFrame: () => video.current,
        analyzer: {
          analyze: (frame, atMs) => {
            const found = analyzer.analyze(frame, atMs);
            setPresence(
              found.some((e) => !e.endedAt && (e.type === "no_face" || e.type === "camera_off"))
                ? "away"
                : "present",
            );
            const fresh = newEpisodes(seen, found);
            if (fresh.length > 0) onEvents?.(fresh);
            return found;
          },
          interrupt: (atMs) => analyzer.interrupt?.(atMs) ?? [],
        },
        isPaused: () => paused.current,
        send: (() => {
          const sender = httpHeartbeatSender(createFrameGuardedFetch());
          // An answer that arrives after the camera is gone says nothing about the screen.
          const report = (ok: boolean) => {
            if (mounted.current) onHeartbeat?.(ok);
          };
          return async (body: string) => {
            try {
              const res = await sender(body);
              report((res as Response | undefined)?.ok ?? false);
              return res;
            } catch (error) {
              report(false);
              throw error;
            }
          };
        })(),
        onVisibility: documentVisibility,
      });
      release.current = () => {
        stopped = true;
        monitor.stop();
        analyzer.close();
        stopTracks();
      };
      monitor.start();
      setState("running");
      loadFaceLandmarker(
        selectDelegate({ webglAvailable: detectWebgl(), forced: forcedDelegate }),
      ).then(
        (loaded) => {
          if (stopped) return loaded.landmarker.close();
          analyzer.attach(loaded.landmarker);
          setDelegate(loaded.delegate);
        },
        () => setUnavailable(true),
      );
    } catch {
      starting.current = false;
      setState("denied");
    }
  }

  return (
    <section
      className={embedded ? "focus-camera-slot" : undefined}
      data-delegate={delegate ?? undefined}
    >
      <video
        ref={video}
        muted
        playsInline
        hidden={!embedded}
        className={embedded ? "focus-video" : undefined}
      />
      {state === "idle" && !embedded && (
        <button type="button" onClick={() => void startOnce(starting, start)}>
          {translate(locale, "monitor.start")}
        </button>
      )}
      {state === "running" && !embedded && (
        <MonitorStatus
          locale={locale}
          delegate={delegate}
          unavailable={unavailable}
          presence={presence}
        />
      )}
      {unavailable && <p role="alert">{translate(locale, "monitor.analysis_unavailable")}</p>}
      {state === "denied" && <p role="alert">{translate(locale, "monitor.denied")}</p>}
    </section>
  );
}
