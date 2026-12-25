import type { ReactNode } from "react";
import type { TicketSignal } from "@my-wife/contracts";
import {
  cameraView,
  stateView,
  URGENT_REASONS,
  type ActionId,
  type ClockHalt,
  type FocusBlock,
  type FocusState,
  type LogLine,
} from "../lib/focus-screen";
import type { ReasonKind } from "../lib/focus-session";
import { translate, type Locale } from "../lib/i18n";
import { Chip, ScrollArea, Skeleton } from "./ui";

const RING_RADIUS = 52;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

export interface UrgentPrompt {
  ticketId: string;
  signal: TicketSignal | null;
  /** Seconds left before the silence fault, counted from the server clock. */
  secondsLeft: number;
}

export type SwitchId = "pip" | "sound" | "fullscreen";
export type SignalValue = "unknown" | "yes" | "no";

export interface FocusSessionViewProps {
  locale: Locale;
  /** The three cards show skeletons while loading; the centre card says why on error or empty. */
  status?: "ready" | "loading" | "error" | "empty";
  state: FocusState;
  /** Why the clock stands still, also while the urgent prompt hides it in `state`. */
  halt: ClockHalt;
  startAllowed: boolean;
  block: FocusBlock | null;
  /** `monitor.supervision_level` is not `full`: the camera is not used. */
  reducedMonitoring: boolean;
  clockText: string;
  /** Share of the work phase left, 0 to 1. */
  fraction: number;
  workMinutes: number;
  pomodoroPercent: number;
  pomodoroText: string;
  /** Null when unknown, shown as "–". */
  distractions: number | null;
  faultPoints: number | null;
  /** The summary route could not answer: no number is shown. */
  summaryFailed: boolean;
  /** Newest first. */
  log: LogLine[];
  urgent: UrgentPrompt | null;
  leaveOpen: boolean;
  leaveReason: string;
  /** Locale key of a refused action, shown under the buttons. */
  notice: string | null;
  connection: "stable" | "unstable";
  presence: SignalValue;
  tabOpen: SignalValue;
  switches: Record<SwitchId, boolean>;
  /** True while the camera is running on the device. The frame never shows its video. */
  cameraLive?: boolean;
  /** The video element, supplied by the screen. */
  camera: ReactNode;
  onAction: (action: ActionId) => void;
  onLeaveReason: (text: string) => void;
  onSendLeave: () => void;
  onCancelLeave: () => void;
  onReason: (kind: ReasonKind) => void;
  onSwitch: (id: SwitchId, on: boolean) => void;
  onRetry?: () => void;
}

const CHIP_TONE = {
  neutral: "neutral",
  success: "success",
  warning: "warning",
  danger: "danger",
  primary: "neutral",
} as const;

/** Presentational focus session screen: no timers, no network, so it can be rendered in tests. */
export function FocusSessionView(props: FocusSessionViewProps) {
  const { locale, state, urgent } = props;
  const status = props.status ?? "ready";
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const view = stateView(state, props.startAllowed, props.halt);
  const awayKey = state === "away" && urgent?.signal ? `focus.away.${urgent.signal}` : null;
  const chipText = t(awayKey ?? view.chip);
  const reduced = props.reducedMonitoring;
  const unmonitored = props.block?.monitored === false;
  const noCamera = reduced || unmonitored;
  const live = props.cameraLive === true && !noCamera;
  const cam = cameraView({
    state,
    reduced,
    unmonitored,
    live,
    presence: props.presence,
    halt: props.halt,
    signal: urgent?.signal,
  });
  const ready = status === "ready";

  const blockLine = [props.block?.range, noCamera ? "" : t("focus.block.monitored")]
    .filter(Boolean)
    .join(" · ");

  const actionLabel = (id: ActionId) => t(`focus.action.${id}`);
  const primary: ActionId[] = state === "focusing" || state === "away" ? ["finish"] : [];
  const primaryAction = (id: ActionId) =>
    primary.includes(id) || id === "start" || id === "resume" || id === "restart";
  const switchLabels: Record<SwitchId, string> = {
    pip: t("focus.switch.pip"),
    sound: t("focus.switch.sound"),
    fullscreen: t("focus.switch.fullscreen"),
  };
  const signal = (value: SignalValue) =>
    value === "yes"
      ? { text: t("focus.signal.yes"), ok: true }
      : value === "no"
        ? { text: t("focus.signal.no"), ok: false }
        : { text: t("focus.signal.not_measured"), ok: null };
  const signals = [
    { label: t("focus.signal.present"), ...signal(props.presence) },
    { label: t("focus.signal.tab"), ...signal(props.tabOpen) },
    {
      label: t("focus.signal.connection"),
      text: t(props.connection === "stable" ? "focus.signal.stable" : "focus.signal.unstable"),
      ok: props.connection === "stable",
    },
    { label: t("focus.signal.looking"), text: t("focus.signal.noted_only"), ok: null },
  ];
  const skeleton = (rows: number) => (
    <div className="focus-skeleton">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} label={t("focus.loading")} height="28px" />
      ))}
    </div>
  );

  return (
    <div className="focus-page">
      <header className="focus-header">
        <a className="focus-back" href="/schedule">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M15 5l-7 7 7 7" />
          </svg>
          {t("focus.back")}
        </a>
        <h1 className="focus-title">{t("focus.title")}</h1>
        {ready ? (
          <Chip tone={CHIP_TONE[view.tone]} className={`focus-state focus-state-${view.tone}`}>
            {chipText}
          </Chip>
        ) : null}
      </header>
      <main className="focus-main">
        {status === "ready" || status === "loading" ? (
          <section className="mw-card focus-block">
            {!ready || !props.block ? (
              skeleton(5)
            ) : (
              <>
                <span className="focus-label">{t("focus.block.label")}</span>
                <span className="focus-block-title">{props.block.title}</span>
                {blockLine ? (
                  <span className="focus-label focus-label-plain">{blockLine}</span>
                ) : null}
                {noCamera ? (
                  <span className="focus-label focus-label-plain">
                    {t(unmonitored ? "focus.block.unmonitored" : "focus.block.reduced")}
                  </span>
                ) : null}
                <div className="focus-pomodoro">
                  <span>{t("focus.pomodoro")}</span>
                  <strong>{props.pomodoroText}</strong>
                </div>
                <div
                  className="focus-bar"
                  role="progressbar"
                  aria-label={t("focus.pomodoro")}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={props.pomodoroPercent}
                >
                  <div className="focus-bar-fill" style={{ width: `${props.pomodoroPercent}%` }} />
                </div>
                <div className="focus-tiles">
                  <div className="focus-tile">
                    <span className="focus-label focus-label-small">{t("focus.distractions")}</span>
                    <span className="focus-tile-value">
                      {props.summaryFailed ? "–" : (props.distractions ?? "–")}
                    </span>
                  </div>
                  <div className="focus-tile">
                    <span className="focus-label focus-label-small">{t("focus.fault_points")}</span>
                    <span className="focus-tile-value">
                      {props.summaryFailed ? "–" : (props.faultPoints ?? "–")}
                    </span>
                  </div>
                </div>
                {props.summaryFailed ? (
                  <p role="alert" className="focus-notice">
                    {t("focus.summary_unavailable")}
                  </p>
                ) : null}
                <strong className="focus-log-title">{t("focus.log.title")}</strong>
                <ScrollArea label={t("focus.log.label")} maxHeight="220px" className="focus-log">
                  {props.log.length === 0 ? (
                    <div className="focus-log-row focus-log-info">
                      <span className="focus-log-time">--:--:--</span>
                      <span>
                        {t(state === "ended" ? "focus.log.empty_ended" : "focus.log.empty")}
                      </span>
                    </div>
                  ) : (
                    props.log.map((line, i) => (
                      <div
                        key={`${line.time}-${i}`}
                        className={`focus-log-row focus-log-${line.tone}`}
                      >
                        <span className="focus-log-time">{line.time}</span>
                        <span>{line.text}</span>
                      </div>
                    ))
                  )}
                </ScrollArea>
                <a className="focus-link" href="/budget?tab=penalties">
                  {t("focus.penalties_link")}
                </a>
              </>
            )}
          </section>
        ) : null}

        <section className="mw-card focus-clock-card">
          {status === "loading" ? (
            skeleton(4)
          ) : status === "error" ? (
            <div role="alert" className="focus-state-message">
              <p>{t("focus.error")}</p>
              <button type="button" className="focus-button" onClick={props.onRetry}>
                {t("focus.retry")}
              </button>
            </div>
          ) : status === "empty" ? (
            <div className="focus-state-message" role="status">
              <p>{t("focus.empty")}</p>
              <a className="focus-link" href="/schedule">
                {t("focus.back")}
              </a>
            </div>
          ) : (
            <>
              <div className="focus-ring" role="timer" aria-label={t("countdown.label")}>
                <svg viewBox="0 0 120 120" width="100%" height="100%" aria-hidden="true">
                  <circle className="focus-ring-track" cx="60" cy="60" r={RING_RADIUS} />
                  <circle
                    className="focus-ring-value"
                    cx="60"
                    cy="60"
                    r={RING_RADIUS}
                    strokeDasharray={RING_LENGTH}
                    strokeDashoffset={RING_LENGTH * (1 - props.fraction)}
                    transform="rotate(-90 60 60)"
                  />
                </svg>
                <div className="focus-ring-text">
                  <span
                    className={`focus-time mw-tabular${state === "paused" || props.halt === "paused" ? " focus-time-paused" : ""}`}
                  >
                    {props.clockText}
                  </span>
                  <span className="focus-label focus-label-plain">
                    {t(view.note, { minutes: props.workMinutes })}
                  </span>
                </div>
              </div>
              <div className="focus-actions">
                {view.actions.map((id) => (
                  <button
                    key={id}
                    type="button"
                    className={`focus-button${primaryAction(id) ? " focus-button-primary" : ""}`}
                    onClick={() => props.onAction(id)}
                  >
                    {actionLabel(id)}
                  </button>
                ))}
              </div>
              {props.notice ? (
                <p role="alert" className="focus-notice">
                  {t(props.notice)}
                </p>
              ) : null}
              {props.leaveOpen ? (
                <div className="focus-leave">
                  <label className="focus-leave-label">
                    {t("focus.leave.label")}
                    <input
                      className="focus-input"
                      type="text"
                      value={props.leaveReason}
                      placeholder={t("focus.leave.placeholder")}
                      onChange={(e) => props.onLeaveReason(e.target.value)}
                    />
                  </label>
                  <div className="focus-leave-actions">
                    <button
                      type="button"
                      className="focus-button focus-button-primary focus-button-small"
                      aria-disabled={props.leaveReason.trim() === "" ? true : undefined}
                      onClick={() => {
                        if (props.leaveReason.trim() !== "") props.onSendLeave();
                      }}
                    >
                      {t("focus.leave.send")}
                    </button>
                    <button
                      type="button"
                      className="focus-button focus-button-small"
                      onClick={props.onCancelLeave}
                    >
                      {t("focus.leave.cancel")}
                    </button>
                  </div>
                </div>
              ) : null}
              {urgent ? (
                <div
                  role="alertdialog"
                  aria-label={t("focus.urgent.label")}
                  className="focus-urgent"
                >
                  <strong className="focus-urgent-heading">
                    {t(`focus.urgent.heading.${urgent.signal ?? "no_face"}`)}
                  </strong>
                  <span className="focus-urgent-body">
                    {t("focus.urgent.body", { seconds: urgent.secondsLeft })}
                  </span>
                  <div className="focus-reasons">
                    {URGENT_REASONS.map((kind) => (
                      <button
                        key={kind}
                        type="button"
                        className="focus-reason"
                        onClick={() => props.onReason(kind)}
                      >
                        {t(`focus.reason.${kind}`)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="focus-switches">
                {(Object.keys(switchLabels) as SwitchId[]).map((id) => (
                  <button
                    key={id}
                    type="button"
                    role="switch"
                    aria-checked={props.switches[id]}
                    className="focus-switch"
                    onClick={() => props.onSwitch(id, !props.switches[id])}
                  >
                    <span className="focus-switch-label">{switchLabels[id]}</span>
                    <span
                      aria-hidden="true"
                      className={`focus-switch-track${props.switches[id] ? " focus-switch-on" : ""}`}
                    >
                      <span className="focus-switch-knob" />
                    </span>
                  </button>
                ))}
              </div>
            </>
          )}
        </section>

        {status === "ready" || status === "loading" ? (
          <section className="mw-card focus-camera-card">
            {!ready ? (
              skeleton(5)
            ) : (
              <>
                <div className="focus-camera-head">
                  <h2 className="focus-camera-title">{t("focus.camera.title")}</h2>
                  <Chip
                    tone={CHIP_TONE[cam.tone]}
                    className={`focus-camera-chip focus-state-${cam.tone}`}
                  >
                    {t(cam.chip)}
                  </Chip>
                </div>
                <div role="img" aria-label={t("focus.camera.frame")} className="focus-frame">
                  {props.camera}
                  <svg
                    width="40"
                    height="40"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <rect x="3" y="6" width="13" height="12" rx="3" />
                    <path d="M16 10l5-3v10l-5-3z" />
                  </svg>
                  <span className="focus-frame-note">{t(cam.note)}</span>
                </div>
                <p className="focus-privacy">{t("focus.privacy")}</p>
                <div className="focus-signals">
                  {signals.map((s) => (
                    <div key={s.label} className="focus-signal">
                      <span>{s.label}</span>
                      <span
                        className={`focus-signal-value${s.ok === true ? " focus-signal-ok" : s.ok === false ? " focus-signal-bad" : ""}`}
                      >
                        {s.text}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>
        ) : null}
      </main>
    </div>
  );
}
