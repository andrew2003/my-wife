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
} from "../lib/camera-monitor";
import { loadDeviceAnalyzer, type DeviceAnalyzer } from "../lib/face-analyzer";
import { createFrameGuardedFetch } from "../lib/frame-guard";
import { translate, type Locale } from "../lib/i18n";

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
}) {
  const { locale, sessionId, forcedDelegate, heartbeatEverySeconds, onEvents } = props;
  const video = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<"idle" | "running" | "denied">("idle");
  const [delegate, setDelegate] = useState<Delegate | null>(null);
  const [presence, setPresence] = useState<"present" | "away">("present");
  const [unavailable, setUnavailable] = useState(false);
  const paused = useRef(false);
  paused.current = props.paused ?? false;
  const release = useRef<(() => void) | null>(null);
  const mounted = useRef(true);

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
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      const stopTracks = () => stream.getTracks().forEach((track) => track.stop());
      if (!mounted.current) return stopTracks();
      release.current = stopTracks;
      if (video.current) {
        video.current.srcObject = stream;
        await video.current.play();
      }
      // The heartbeat starts at once; analysis joins it when the model has loaded.
      let analyzer: DeviceAnalyzer | null = null;
      let stopped = false;
      const seen = new Set<string>();
      const monitor = createCameraMonitor({
        sessionId,
        heartbeatEverySeconds,
        // The frame stays in the page; only the analyser sees it.
        grabFrame: () => video.current,
        analyzer: {
          analyze: (frame, atMs) => {
            if (!analyzer) return [];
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
          interrupt: (atMs) => analyzer?.interrupt?.(atMs) ?? [],
        },
        isPaused: () => paused.current,
        send: httpHeartbeatSender(createFrameGuardedFetch()),
        onVisibility: documentVisibility,
      });
      release.current = () => {
        stopped = true;
        monitor.stop();
        analyzer?.close();
        stopTracks();
      };
      monitor.start();
      setState("running");
      loadDeviceAnalyzer(
        selectDelegate({ webglAvailable: detectWebgl(), forced: forcedDelegate }),
      ).then(
        (loaded) => {
          if (stopped) return loaded.close();
          analyzer = loaded;
          setDelegate(loaded.delegate);
        },
        () => setUnavailable(true),
      );
    } catch {
      setState("denied");
    }
  }

  return (
    <section>
      <video ref={video} muted playsInline hidden />
      {state === "idle" && (
        <button type="button" onClick={() => void start()}>
          {translate(locale, "monitor.start")}
        </button>
      )}
      {state === "running" && (
        <p data-testid="monitor-status">
          {translate(locale, "monitor.running")}{" "}
          {delegate && translate(locale, "monitor.delegate", { delegate })}{" "}
          <span data-testid="presence-status" role="status">
            {translate(locale, `monitor.presence.${presence}`)}
          </span>
        </p>
      )}
      {unavailable && <p role="alert">{translate(locale, "monitor.analysis_unavailable")}</p>}
      {state === "denied" && <p role="alert">{translate(locale, "monitor.denied")}</p>}
    </section>
  );
}
