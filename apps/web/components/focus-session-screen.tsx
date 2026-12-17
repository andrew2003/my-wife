"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { documentVisibility, followSessionClock, systemClock } from "../lib/countdown";
import {
  findRunningSession,
  finishEarly,
  giveReason,
  leaveWithReason,
  loadFaultCount,
  loadFocusSession,
  loadOpenTicket,
  pauseSession,
  pomodoroPercent,
  resumeSession,
  ringFraction,
  urgentSecondsLeft,
  type ClockChange,
  type FocusSession,
  type OpenTicket,
  type ReasonKind,
} from "../lib/focus-session";
import { translate, type Locale } from "../lib/i18n";
import { CameraMonitor } from "./camera-monitor";
import { FocusSessionView } from "./focus-session-view";
import { EndSoundToggle, PipToggle } from "./session-countdown";
import { formatRemaining } from "../lib/countdown";
import { EmptyState, ErrorState, Skeleton } from "./ui";

/** How often the fault count and the urgent ticket are re-read, in milliseconds. */
const POLL_MS = 15_000;

/** Loads the session, runs the server-clock countdown and wires every action. */
export function FocusSessionScreen(props: {
  locale: Locale;
  /** Empty when the screen was opened without one; the running session is looked up then. */
  sessionId: string;
  /** The task whose session to open, as linked from the schedule screen. */
  taskId?: string;
  heartbeatEverySeconds: number;
  forcedDelegate?: string;
}) {
  const { locale, taskId } = props;
  const [sessionId, setSessionId] = useState(props.sessionId);
  const [status, setStatus] = useState<"loading" | "ready" | "error" | "ended" | "none">("loading");
  const [session, setSession] = useState<FocusSession | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [paused, setPaused] = useState(false);
  const [distractions, setDistractions] = useState(0);
  const [faults, setFaults] = useState<number | null>(null);
  const [ticket, setTicket] = useState<OpenTicket | null>(null);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const offsetRef = useRef(0);

  const show = useCallback((s: FocusSession) => {
    offsetRef.current = s.serverOffsetMs;
    setSession(s);
    setStatus(s.phase === "done" ? "ended" : "ready");
    // A pause that is over, also one that ran out on its own, leaves the paused state.
    if (!s.pause) setPaused(false);
  }, []);

  const load = useCallback(async () => {
    if (sessionId === "") {
      const found = await findRunningSession(taskId ?? null, new Date(systemClock.now()));
      if (found.status === "found") return setSessionId(found.sessionId);
      return setStatus(found.status);
    }
    const s = await loadFocusSession(sessionId);
    if (!s) return setStatus("error");
    show(s);
  }, [sessionId, taskId, show]);

  useEffect(() => {
    void load();
  }, [load]);

  // The ring and the number come from the server's clock, never from counted ticks.
  useEffect(() => {
    if (!session) return;
    const c = followSessionClock({
      session,
      read: () => loadFocusSession(sessionId),
      onChange: show,
      onTick: setRemaining,
      visibility: documentVisibility,
    });
    return c.stop;
  }, [session, sessionId, show]);

  useEffect(() => {
    if (!session) return;
    let alive = true;
    const poll = async () => {
      const [count, open] = await Promise.all([
        loadFaultCount(session.startedAtMs),
        loadOpenTicket(),
      ]);
      if (!alive) return;
      setFaults(count);
      setTicket(open);
    };
    void poll();
    const id = setInterval(() => void poll(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [session]);

  const finish = async (run: () => Promise<boolean>) => {
    const ok = await run();
    if (ok) setStatus("ended");
    else setNotice(translate(locale, "focus.action_failed"));
  };

  const pick = (kind: ReasonKind) => {
    if (leaveOpen) {
      void finish(() => leaveWithReason(sessionId, { kind, ticketId: ticket?.ticketId ?? null }));
      setLeaveOpen(false);
      return;
    }
    if (ticket) {
      void giveReason(ticket.ticketId, kind).then((ok) =>
        ok ? setTicket(null) : setNotice(translate(locale, "focus.action_failed")),
      );
    }
  };

  const changeClock = (change: Promise<ClockChange>, pausedAfter: boolean) =>
    void change.then((res) => {
      if (!res.ok) return setNotice(translate(locale, res.messageKey));
      show(res.session);
      setPaused(pausedAfter);
    });

  if (status === "none") {
    return <EmptyState title={translate(locale, "focus.empty")} />;
  }
  if (status === "loading") return <Skeleton label={translate(locale, "focus.loading")} />;
  if (status === "error" || !session) {
    return (
      <ErrorState
        title={translate(locale, "focus.error")}
        retryLabel={translate(locale, "focus.retry")}
        onRetry={() => {
          setStatus("loading");
          void load();
        }}
      />
    );
  }
  if (status === "ended") {
    return <p role="status">{translate(locale, "focus.ended")}</p>;
  }

  return (
    <>
      <FocusSessionView
        locale={locale}
        session={session}
        remainingSeconds={remaining}
        fraction={ringFraction(remaining, session.durationMinutes)}
        pomodoroPercent={pomodoroPercent(remaining, session.durationMinutes)}
        distractions={distractions}
        faults={faults}
        paused={paused}
        urgent={
          ticket
            ? {
                ticketId: ticket.ticketId,
                secondsLeft: urgentSecondsLeft(
                  ticket.answerByMs,
                  systemClock.now() + offsetRef.current,
                ),
              }
            : null
        }
        leaveOpen={leaveOpen}
        onPause={() => changeClock(pauseSession(sessionId), true)}
        onResume={() => changeClock(resumeSession(sessionId), false)}
        onFinish={() => void finish(() => finishEarly(sessionId))}
        onLeave={() => setLeaveOpen(true)}
        onCloseLeave={() => setLeaveOpen(false)}
        onFullscreen={() => {
          if (document.fullscreenElement) void document.exitFullscreen();
          else void document.documentElement.requestFullscreen?.();
        }}
        onReason={pick}
        extras={
          <>
            <PipToggle locale={locale} text={formatRemaining(remaining)} />
            <EndSoundToggle
              locale={locale}
              endsAtMs={session.remainingSeconds > 0 ? session.endsAtMs : null}
              paused={session.pause !== null}
              serverOffsetMs={session.serverOffsetMs}
            />
          </>
        }
        camera={
          <CameraMonitor
            locale={locale}
            sessionId={sessionId}
            heartbeatEverySeconds={props.heartbeatEverySeconds}
            forcedDelegate={props.forcedDelegate}
            // The end of the work phase starts a break even before the session is read again.
            paused={paused || session.phase === "break" || remaining <= 0}
            onEvents={(events) => setDistractions((n) => n + events.length)}
          />
        }
      />
      {notice ? <p role="status">{notice}</p> : null}
    </>
  );
}
