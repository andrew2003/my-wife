"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SETTINGS } from "@my-wife/contracts";
import {
  documentVisibility,
  followSessionClock,
  formatRemaining,
  systemClock,
} from "../lib/countdown";
import {
  createEndSound,
  endSoundAction,
  loadEndSoundSettings,
  type EndSound,
} from "../lib/end-sound";
import {
  cardNumbers,
  clockHalt,
  finishEarlyTask,
  focusState,
  frozenRemaining,
  loadFocusSettings,
  loadFocusTarget,
  loadRestart,
  loadSummary,
  loadTaskOpen,
  sessionLog,
  startSession,
  stopWithReason,
  timerPicture,
  usesCamera,
  type ActionId,
  type FocusBlock,
  type FocusSettings,
  type LogLine,
} from "../lib/focus-screen";
import { loadFocusSwitches, saveFocusSwitches, type FocusSwitches } from "../lib/focus-switches";
import {
  analysisHeld,
  giveReason,
  loadFocusSession,
  loadOpenTicket,
  signalRows,
  pauseSession,
  resumeSession,
  stillOpen,
  urgentSecondsLeft,
  type ClockChange,
  type FocusSession,
  type OpenTicket,
  type ReasonKind,
  type ShownSession,
} from "../lib/focus-session";
import { translate, type Locale } from "../lib/i18n";
import { browserPipApi, openCountdownPip, type CountdownPip } from "../lib/pip";
import { CameraMonitor } from "./camera-monitor";
import { FocusSessionView, type SwitchId } from "./focus-session-view";

/**
 * How often the session, its summary and the urgent ticket are read again, in milliseconds. There
 * is no push channel, so this is how a change made elsewhere reaches an open screen.
 */
const POLL_MS = 15_000;

/** Loads the block and its session, runs the server-clock countdown and wires every action. */
export function FocusSessionScreen(props: {
  locale: Locale;
  /** Empty when the screen was opened without one; the block and its session are looked up. */
  sessionId: string;
  /** The task whose session to open, as linked from Home and the schedule screen. */
  taskId?: string;
  heartbeatEverySeconds: number;
  forcedDelegate?: string;
}) {
  const { locale } = props;
  const [status, setStatus] = useState<"loading" | "ready" | "error" | "empty">("loading");
  const [settings, setSettings] = useState<FocusSettings | null>(null);
  const [block, setBlock] = useState<FocusBlock | null>(null);
  const [startAllowed, setStartAllowed] = useState(false);
  const [session, setSession] = useState<FocusSession | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [summary, setSummary] = useState<{
    distractions: number;
    faultPoints: number;
    log: LogLine[];
  } | null>(null);
  const [summaryFailed, setSummaryFailed] = useState(false);
  const [ticket, setTicket] = useState<OpenTicket | null>(null);
  const [nowMs, setNowMs] = useState(() => systemClock.now());
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [leaveReason, setLeaveReason] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [switches, setSwitches] = useState<FocusSwitches>(loadFocusSwitches);
  const [connection, setConnection] = useState<"stable" | "unstable">("stable");
  const [camera, setCamera] = useState({
    running: false,
    modelReady: false,
    presence: "present" as "present" | "away",
  });
  const [tabVisible, setTabVisible] = useState(true);
  const pip = useRef<CountdownPip | null>(null);
  const sound = useRef<EndSound | null>(null);
  // The session on the screen, so that a late answer about an earlier or ended one is dropped.
  const shownSession = useRef<ShownSession | null>(null);
  shownSession.current = session && { id: session.id, ended: session.phase === "done" };

  const show = useCallback((s: FocusSession) => setSession(s), []);

  const load = useCallback(async () => {
    const loaded = await loadFocusSettings();
    setSettings(loaded);
    const found = await loadFocusTarget(
      { sessionId: props.sessionId, taskId: props.taskId ?? null },
      new Date(systemClock.now()),
      loaded,
    );
    if (found.status !== "ready") return setStatus(found.status);
    setBlock(found.block);
    setStartAllowed(found.startAllowed);
    setSession(found.session);
    setStatus("ready");
  }, [props.sessionId, props.taskId]);

  useEffect(() => {
    void load();
  }, [load]);

  // The ring and the number come from the server's clock, never from counted ticks.
  useEffect(() => {
    if (!session || session.phase === "done") return;
    const c = followSessionClock({
      session,
      read: () => loadFocusSession(session.id),
      onChange: show,
      onTick: setRemaining,
      visibility: documentVisibility,
      pollMs: POLL_MS,
    });
    return c.stop;
  }, [session, show]);

  const monitored = block?.monitored !== false;
  const readSummary = useCallback(
    async (id: string) => {
      const data = await loadSummary(id);
      if (shownSession.current?.id !== id) return;
      setSummaryFailed(data === null);
      if (!data || !settings) return;
      setSummary({
        distractions: data.distractionCount,
        faultPoints: data.faultPoints,
        log: sessionLog(data.log, locale, settings, monitored),
      });
    },
    [locale, settings, monitored],
  );

  const sessionId = session?.id ?? null;
  const ended = session?.phase === "done";
  const taskId = block?.taskId ?? null;

  // After a session is over only the server knows whether its task still takes work: "Finished
  // early" completes it, here or elsewhere. The answer is kept with the session it was read for.
  const [restartFor, setRestartFor] = useState<string | null>(null);
  useEffect(() => {
    setRestartFor(null);
    if (!ended || !sessionId || !taskId || !settings) return;
    let alive = true;
    void loadTaskOpen(taskId, new Date(systemClock.now()), settings.timeZone).then((open) => {
      if (alive && open) setRestartFor(sessionId);
    });
    return () => {
      alive = false;
    };
  }, [ended, sessionId, taskId, settings]);
  // A pending "Start a new session"; dropped when the session or the task changes, or on leaving.
  const restarting = useRef<object | null>(null);
  useEffect(
    () => () => {
      restarting.current = null;
    },
    [sessionId, taskId],
  );

  useEffect(() => {
    if (!sessionId || !settings) return;
    let alive = true;
    const poll = async () => {
      const [open] = await Promise.all([loadOpenTicket(), readSummary(sessionId)]);
      if (alive) setTicket(ended ? null : open);
    };
    void poll();
    const id = setInterval(() => void poll(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [sessionId, settings, ended, readSummary]);

  // The prompt counts seconds on the server clock, which the session read measured.
  useEffect(() => {
    if (!ticket) return;
    const id = setInterval(() => setNowMs(systemClock.now()), 1000);
    return () => clearInterval(id);
  }, [ticket]);

  useEffect(() => {
    const onChange = () => setTabVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  // End sound: scheduled on the audio clock at the server end time.
  useEffect(() => {
    sound.current = createEndSound({ settings: loadEndSoundSettings() });
    return () => sound.current?.cancel();
  }, []);
  useEffect(() => {
    const action = endSoundAction(session, switches.sound);
    if (action === "cancel") return sound.current?.cancel();
    if (action === "keep" || !session) return;
    sound.current?.schedule(session.endsAtMs, {
      now: () => systemClock.now() + session.serverOffsetMs,
    });
  }, [session, switches.sound]);

  // Floating window: opened inside a click handler (the browser demands a user gesture), closed
  // with the session or the switch. A reload with a running session does not reopen it.
  const running = session !== null && session.phase !== "done";
  useEffect(() => {
    pip.current?.update(formatRemaining(remaining));
  }, [remaining]);
  useEffect(() => {
    if ((!running || !switches.pip) && pip.current) pip.current.close();
  }, [running, switches.pip]);
  useEffect(() => () => pip.current?.close(), []);
  const openPip = (seconds: number) => {
    if (pip.current) return;
    void openCountdownPip(browserPipApi(), {
      title: translate(locale, "countdown.label"),
      onClose: () => {
        pip.current = null;
      },
    }).then((opened) => {
      if (!opened) return;
      pip.current = opened;
      opened.update(formatRemaining(seconds));
    });
  };

  useEffect(() => {
    const onChange = () =>
      setSwitches((s) => ({ ...s, fullscreen: document.fullscreenElement !== null }));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const setSwitch = (id: SwitchId, on: boolean) => {
    if (id === "fullscreen") {
      if (on) void document.documentElement.requestFullscreen?.();
      else if (document.fullscreenElement) void document.exitFullscreen();
      return;
    }
    const next = { ...switches, [id]: on };
    setSwitches(next);
    if (id === "pip" && on && running) openPip(remaining);
    saveFocusSwitches(typeof localStorage === "undefined" ? undefined : localStorage, next);
  };

  /** Reads the session again after it was stopped, so the ended state comes from the server. */
  const refresh = async (id: string) => {
    const fresh = await loadFocusSession(id);
    if (shownSession.current?.id !== id) return;
    if (fresh) show(fresh);
    else failOpen(id);
  };

  /** The alert line of a failed action; an ended or replaced session has none. */
  const failOpen = (sentFor: string, messageKey = "focus.action_failed") => {
    if (stillOpen(shownSession.current, sentFor)) setNotice(messageKey);
  };

  const changeClock = (sentFor: string, change: Promise<ClockChange>) =>
    void change.then((res) => {
      if (!res.ok) return failOpen(sentFor, res.messageKey);
      // A late success must not put Paused or Focusing back over Ended.
      if (!stillOpen(shownSession.current, sentFor)) return;
      setNotice(null);
      show(res.session);
    });

  const startNew = async () => {
    if (!block) return;
    const res = await startSession(block.taskId);
    if (!res.ok) return setNotice(res.messageKey);
    setNotice(null);
    setTicket(null);
    setSummary(null);
    show(res.session);
  };

  /** "Start a new session": back to what the server says of the task; Start starts the clock. */
  const restart = async () => {
    if (!block || !settings || restarting.current) return;
    const press = {};
    restarting.current = press;
    const found = await loadRestart(block.taskId, new Date(systemClock.now()), settings);
    if (restarting.current !== press) return;
    restarting.current = null;
    if (found.status === "error") return setNotice("focus.action_failed");
    if (found.status === "closed") return setRestartFor(null);
    shownSession.current = found.session && {
      id: found.session.id,
      ended: found.session.phase === "done",
    };
    setBlock(found.block);
    setStartAllowed(found.startAllowed);
    setSession(found.session);
    setSummary(null);
    setSummaryFailed(false);
    setTicket(null);
    setNotice(null);
    setLeaveOpen(false);
    setLeaveReason("");
    setConnection("stable");
    // A reload must show this task, not the old session or the block of the hour.
    window.history.replaceState(
      null,
      "",
      `/schedule/focus?taskId=${encodeURIComponent(found.block.taskId)}`,
    );
  };

  const onAction = (action: ActionId) => {
    // Any press is a user gesture: it allows the sound to play later.
    void sound.current?.unlock();
    setNotice(null);
    const starting = action === "start" || (action === "resume" && session?.phase === "break");
    if (starting && switches.pip) openPip((settings?.workMinutes ?? 0) * 60);
    if (action === "start") return void startNew();
    if (action === "restart") return void restart();
    if (action === "leave") return setLeaveOpen(true);
    if (!session) return;
    if (action === "pause") return changeClock(session.id, pauseSession(session.id));
    if (action === "resume") {
      // A pomodoro break ends with the next pomodoro; a user pause ends with a resume.
      if (session.phase === "break") return void startNew();
      return changeClock(session.id, resumeSession(session.id));
    }
    if (action === "finish" && block) {
      void finishEarlyTask(block.taskId).then((ok) =>
        ok ? refresh(session.id) : failOpen(session.id),
      );
    }
  };

  const sendLeave = () => {
    if (!session || leaveReason.trim() === "") return;
    // The contract keeps the reason kind only; the words stay on this screen.
    void stopWithReason(session.id, "other").then((ok) => {
      if (!ok) return failOpen(session.id);
      setLeaveOpen(false);
      setLeaveReason("");
      return refresh(session.id);
    });
  };

  const pickReason = (kind: ReasonKind) => {
    if (!ticket || !session) return;
    void giveReason(ticket.ticketId, kind).then((ok) => {
      if (!ok) return failOpen(session.id);
      setTicket(null);
      void readSummary(session.id);
    });
  };

  // The camera is gone in a break and after the end, so a heartbeat that failed around either says
  // nothing now.
  useEffect(() => {
    if (session?.phase === "break" || session?.phase === "done") setConnection("stable");
  }, [session]);

  // The session can end elsewhere, with the leave panel open or an alert line up: Ended has neither.
  useEffect(() => {
    if (!ended) return;
    setLeaveOpen(false);
    setLeaveReason("");
    setNotice(null);
  }, [ended]);

  const away = ticket !== null && running;
  const state = focusState({ session, away, blockEnded: block?.ended ?? false });
  const halt = clockHalt(session);
  const reduced = settings !== null && settings.supervision !== "full";
  const workMinutes =
    session?.durationMinutes ??
    settings?.workMinutes ??
    SETTINGS["schedule.pomodoro_work_minutes"].default;
  // The canvas stops the clock and the ring while the urgent prompt is open.
  const held = useRef<number | null>(null);
  held.current = frozenRemaining(held.current, away, remaining);
  const clockRemaining = held.current ?? remaining;
  // The next pomodoro of a break takes its length from the setting, not from the finished session.
  const nextMinutes = session?.phase === "break" ? settings?.workMinutes : undefined;
  const timer = timerPicture(session, clockRemaining, nextMinutes ?? workMinutes);
  const cameraOn = settings !== null && usesCamera(settings.supervision, monitored);
  // `monitor` ends its session with the work time, and a resume starts a new one with a new id.
  const working = session?.phase === "work";
  const camLive = working && camera.running;
  const rows = signalRows({
    running,
    held: session !== null && analysisHeld(session, remaining),
    cameraRunning: camera.running,
    modelReady: camera.modelReady,
    presence: camera.presence,
    tabVisible,
    halt,
    signal: away ? ticket?.signal : null,
  });

  return (
    <FocusSessionView
      locale={locale}
      status={status}
      onRetry={() => {
        setStatus("loading");
        void load();
      }}
      state={state}
      halt={halt}
      startAllowed={ended ? restartFor === sessionId : startAllowed}
      block={block}
      reducedMonitoring={reduced}
      clockText={formatRemaining(timer.clockSeconds)}
      fraction={timer.fraction}
      workMinutes={workMinutes}
      pomodoroPercent={timer.percent}
      {...cardNumbers(state, session, block, summary)}
      summaryFailed={summaryFailed}
      log={summary?.log ?? []}
      urgent={
        ticket && away
          ? {
              ticketId: ticket.ticketId,
              signal: ticket.signal,
              secondsLeft: urgentSecondsLeft(
                ticket.answerByMs,
                nowMs + (session?.serverOffsetMs ?? 0),
              ),
            }
          : null
      }
      leaveOpen={leaveOpen}
      leaveReason={leaveReason}
      notice={notice}
      connection={connection}
      presence={rows.presence}
      tabOpen={rows.tabOpen}
      switches={switches}
      cameraLive={camLive && cameraOn}
      camera={
        working && session && cameraOn ? (
          <CameraMonitor
            key={session.id}
            embedded
            locale={locale}
            sessionId={session.id}
            heartbeatEverySeconds={props.heartbeatEverySeconds}
            forcedDelegate={props.forcedDelegate}
            // Nothing is analysed from zero on, even before the session is read again.
            paused={analysisHeld(session, remaining)}
            onState={setCamera}
            onHeartbeat={(ok) => setConnection(ok ? "stable" : "unstable")}
          />
        ) : null
      }
      onAction={onAction}
      onLeaveReason={setLeaveReason}
      onSendLeave={sendLeave}
      onCancelLeave={() => {
        setLeaveOpen(false);
        setLeaveReason("");
      }}
      onReason={pickReason}
      onSwitch={setSwitch}
    />
  );
}
