import {
  FinishEarlyResponseSchema,
  GetSettingsResponseSchema,
  GetTaskResponseSchema,
  SessionSummaryResponseSchema,
  SETTINGS,
  StartSessionResponseSchema,
  StopSessionRequestSchema,
  StopSessionResponseSchema,
  type ReasonKindSchema,
  type TicketSignal,
} from "@my-wife/contracts";
import type { z } from "zod";
import { systemClock, type Clock } from "./countdown";
import { localDayAndTime } from "./dashboard";
import {
  findRunningSession,
  loadFocusSession,
  ringFraction,
  sessionPercent,
  toFocusSession,
  type FocusSession,
} from "./focus-session";
import { translate, type Locale } from "./i18n";
import { loadDay, safeZone, type DayBlock } from "./schedule-screen";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type ReasonKind = z.infer<typeof ReasonKindSchema>;

/** The four reasons the artboard draws, in its order; "urgent phone call" is `interruption`. */
export const URGENT_REASONS: readonly ReasonKind[] = ["restroom", "interruption", "water", "other"];

export type FocusState = "idle" | "focusing" | "paused" | "break" | "ended" | "away";
export type ActionId = "start" | "pause" | "resume" | "finish" | "leave" | "restart";

/** Why the work clock of a session stands still; null while it runs, and once it has ended. */
export type ClockHalt = "paused" | "break" | null;

export function clockHalt(session: FocusSession | null): ClockHalt {
  if (!session || session.phase === "done") return null;
  if (session.pause !== null) return "paused";
  return session.phase === "break" ? "break" : null;
}

/** Which of the six states the artboard draws the screen is in. */
export function focusState(input: {
  session: FocusSession | null;
  away: boolean;
  /** The block's session is already over and no session can be read (404): "Ended", not idle. */
  blockEnded?: boolean;
}): FocusState {
  const { session, away } = input;
  if (!session) return input.blockEnded ? "ended" : "idle";
  if (session.phase === "done") return "ended";
  if (away) return "away";
  return clockHalt(session) ?? "focusing";
}

/**
 * While the urgent prompt is open the canvas stops the clock and the ring where they were. The
 * server clock goes on; the screen only holds its picture until the prompt closes.
 */
export function frozenRemaining(
  held: number | null,
  away: boolean,
  remaining: number,
): number | null {
  if (!away) return null;
  return held ?? remaining;
}

export interface StateView {
  /** Locale keys of the state chip, the clock note and the camera chip and note. */
  chip: string;
  note: string;
  actions: ActionId[];
  /** Tone of the state chip. */
  tone: "neutral" | "success" | "warning" | "danger" | "primary";
}

/** The table of `docs/web-data-map.md`, "Focus session": chip, clock note and actions. */
export function stateView(
  state: FocusState,
  startAllowed: boolean,
  /** Only "away" needs it: an open prompt does not say whether the clock runs. */
  halt: ClockHalt = null,
): StateView {
  const start = startAllowed;
  switch (state) {
    case "idle":
      return {
        chip: "focus.state.idle",
        note: "focus.note.idle",
        actions: start ? ["start"] : [],
        tone: "neutral",
      };
    case "focusing":
      return {
        chip: "focus.state.focusing",
        note: "focus.note.running",
        actions: ["pause", "finish", "leave"],
        tone: "success",
      };
    case "paused":
    case "break":
      return {
        chip: state === "paused" ? "focus.state.paused" : "focus.state.break",
        note: "focus.note.running",
        actions: ["resume", "leave"],
        tone: "warning",
      };
    case "ended":
      return {
        chip: "focus.state.ended",
        note: "focus.note.ended",
        actions: start ? ["restart"] : [],
        tone: "primary",
      };
    case "away":
      return {
        chip: "focus.state.away",
        note: "focus.note.running",
        actions: halt ? ["resume", "leave"] : ["pause", "finish", "leave"],
        tone: "danger",
      };
  }
}

export interface CameraView {
  chip: string;
  note: string;
  tone: "neutral" | "success" | "danger";
}

/**
 * The camera chip and the frame note. They follow what the camera measures (`presence`), not the
 * state of the session: a running camera whose model has not measured anything yet reads "Not on".
 */
export function cameraView(input: {
  state: FocusState;
  reduced: boolean;
  live: boolean;
  presence: "unknown" | "yes" | "no";
  /** The task has no monitoring, so the note names that and not a reduced level. */
  unmonitored?: boolean;
  /** Under an open urgent prompt: why the clock stands still, and what opened the prompt. */
  halt?: ClockHalt;
  signal?: TicketSignal | null;
}): CameraView {
  const off: CameraView = {
    chip: "focus.camera.off",
    note: "focus.camera.note.idle",
    tone: "neutral",
  };
  if (input.unmonitored) return { ...off, note: "focus.block.unmonitored" };
  if (input.reduced) return { ...off, note: "focus.block.reduced" };
  const paused: CameraView = {
    chip: "focus.camera.paused",
    note: "focus.camera.note.paused",
    tone: "neutral",
  };
  const none: CameraView = {
    chip: "focus.camera.none",
    note: "focus.camera.note.none",
    tone: "danger",
  };
  // Nothing is analysed while halted: only the open signal can still say that nobody is there.
  if (input.state === "away" && input.halt) return input.signal === "no_face" ? none : paused;
  if (input.state === "ended" || input.state === "paused" || input.state === "break") return paused;
  if (!input.live || input.presence === "unknown") return off;
  return input.presence === "yes"
    ? { chip: "focus.camera.sees", note: "focus.camera.note.sees", tone: "success" }
    : none;
}

// ---------------------------------------------------------------------------------------------
// The block shown in the left card
// ---------------------------------------------------------------------------------------------

export interface FocusBlock {
  title: string;
  /** "09:00 – 10:30" in the user's zone. */
  range: string;
  /** Plan task id, the key of sessions and of finish early. */
  taskId: string;
  monitored: boolean;
  pomodoroIndex: number;
  pomodoroCount: number;
  /**
   * The occurrence is done, finished early or missed: its session is over. A task link to a
   * missed block whose task is still open reads false.
   */
  ended: boolean;
}

export interface PickedBlock {
  block: DayBlock;
  /** The named block already ended by its state; the task is not asked here. */
  ended: boolean;
  /** False when the block shown is only the next one: Start is hidden (Q-0029). */
  startAllowed: boolean;
}

/**
 * The block the screen follows. A link names a task. Without one it is the monitored block that is
 * running now, else the next monitored block of the day, with Start hidden.
 */
export function pickBlock(blocks: readonly DayBlock[], taskId: string | null): PickedBlock | null {
  if (taskId) {
    const named = blocks.find((b) => b.occurrence.id === taskId);
    if (named) {
      const st = named.occurrence.state;
      const ended = st === "done" || st === "finished_early" || st === "missed";
      const open = st === "in_progress" || st === "upcoming";
      return { block: named, startAllowed: open, ended };
    }
  }
  const monitored = blocks
    .filter((b) => b.monitored && b.occurrence.id !== null)
    .sort((a, b) => a.start.localeCompare(b.start));
  const now = monitored.find((b) => b.occurrence.state === "in_progress");
  if (now) return { block: now, startAllowed: true, ended: false };
  const next = monitored.find((b) => b.occurrence.state === "upcoming");
  return next ? { block: next, startAllowed: false, ended: false } : null;
}

export interface FocusSettings {
  timeZone: string;
  /** `monitor.supervision_level`; only `full` uses the camera. */
  supervision: string;
  /** `schedule.pomodoro_work_minutes`. */
  workMinutes: number;
  /** `schedule.pomodoro_break_minutes`, named by the log line of a finished pomodoro. */
  breakMinutes: number;
}

/**
 * Whether the screen uses the camera: the task is monitored and the supervision level is `full`.
 * The camera and the session log both ask here, so they cannot disagree.
 */
export function usesCamera(supervision: string, monitored: boolean): boolean {
  return monitored && supervision === "full";
}

/** The three settings of the screen, each with its registry default when unreadable. */
export async function loadFocusSettings(doFetch: FetchLike = fetch): Promise<FocusSettings> {
  const fallback: FocusSettings = {
    timeZone: SETTINGS["calendar.time_zone"].default,
    supervision: SETTINGS["monitor.supervision_level"].default,
    workMinutes: SETTINGS["schedule.pomodoro_work_minutes"].default,
    breakMinutes: SETTINGS["schedule.pomodoro_break_minutes"].default,
  };
  try {
    const res = await doFetch("/api/settings", { cache: "no-store" });
    const parsed = GetSettingsResponseSchema.safeParse(await res.json());
    if (!res.ok || !parsed.success || !parsed.data.ok) return fallback;
    const v = parsed.data.data.values;
    const zone = v["calendar.time_zone"];
    const level = v["monitor.supervision_level"];
    const minutes = v["schedule.pomodoro_work_minutes"];
    const rest = v["schedule.pomodoro_break_minutes"];
    return {
      timeZone: typeof zone === "string" ? safeZone(zone) : fallback.timeZone,
      supervision: typeof level === "string" ? level : fallback.supervision,
      workMinutes: typeof minutes === "number" && minutes > 0 ? minutes : fallback.workMinutes,
      breakMinutes: typeof rest === "number" && rest > 0 ? rest : fallback.breakMinutes,
    };
  } catch {
    return fallback;
  }
}

export type BlockResult =
  | { status: "ready"; block: FocusBlock; startAllowed: boolean }
  | { status: "empty" }
  | { status: "error" };

/** Reads today's blocks (the date in the user's zone) and picks the one to show. */
export async function loadFocusBlock(
  wantedTaskId: string | null,
  now: Date,
  settings: FocusSettings,
  doFetch: FetchLike = fetch,
): Promise<BlockResult> {
  const day = await loadDay(localDayAndTime(now, settings.timeZone).day, doFetch);
  if (day.status !== "ready") return { status: "error" };
  const picked = pickBlock(day.data.blocks, wantedTaskId);
  const taskId = picked?.block.occurrence.id;
  if (!picked || !taskId) return { status: "empty" };
  const { block } = picked;
  return {
    status: "ready",
    startAllowed: picked.startAllowed,
    block: {
      title: block.name,
      range: `${block.start} – ${block.end}`,
      taskId,
      monitored: block.monitored,
      pomodoroIndex: block.occurrence.pomodoroIndex ?? 1,
      pomodoroCount: block.occurrence.pomodoroCount ?? 1,
      ended: picked.ended,
    },
  };
}

/**
 * Whether the server still takes a session for the task: one in progress, or one planned that was
 * not left behind with its window on an earlier local day. The time of the window does not count.
 */
function isOpenTask(
  task: { state: string; day: string; window: unknown },
  now: Date,
  timeZone: string,
): boolean {
  if (task.state === "in_progress") return true;
  if (task.state !== "planned") return false;
  return task.window === null || task.day >= localDayAndTime(now, timeZone).day;
}

/** The task as the server holds it now; null when it cannot be read. */
async function loadTask(taskId: string, doFetch: FetchLike) {
  try {
    const res = await doFetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
      cache: "no-store",
    });
    const parsed = GetTaskResponseSchema.safeParse(await res.json());
    return res.ok && parsed.success && parsed.data.ok ? parsed.data.data.task : null;
  } catch {
    return null;
  }
}

/** Whether a new session may follow one that is over; false when the task cannot be read. */
export async function loadTaskOpen(
  taskId: string,
  now: Date,
  timeZone: string,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  const task = await loadTask(taskId, doFetch);
  return task !== null && isOpenTask(task, now, timeZone);
}

/**
 * The card of a task that is no block of today: planned outside the timetable, or on another day,
 * as after a session that ran past midnight. Null when the task cannot be read.
 */
async function loadTaskBlock(
  taskId: string,
  session: FocusSession | null,
  now: Date,
  timeZone: string,
  doFetch: FetchLike,
): Promise<Extract<BlockResult, { status: "ready" }> | null> {
  const task = await loadTask(taskId, doFetch);
  if (!task) return null;
  const open = isOpenTask(task, now, timeZone);
  return {
    status: "ready",
    startAllowed: open,
    block: {
      title: task.title,
      range: task.window ? `${task.window.start} – ${task.window.end}` : "",
      taskId: task.id,
      monitored: task.monitoringProfile === "camera",
      pomodoroIndex: session?.pomodoroIndex ?? 1,
      pomodoroCount: session?.pomodoroCount ?? 1,
      ended: !open,
    },
  };
}

export type FocusTarget =
  | (Extract<BlockResult, { status: "ready" }> & { session: FocusSession | null })
  | { status: "empty" }
  | { status: "error" };

/**
 * What the screen follows. A named session or task comes first. A screen opened without either
 * shows the running session, whether or not its task is monitored; else the block of the hour.
 */
export async function loadFocusTarget(
  link: { sessionId: string; taskId: string | null },
  now: Date,
  settings: FocusSettings,
  doFetch: FetchLike = fetch,
): Promise<FocusTarget> {
  const read = (id: string) => loadFocusSession(id, systemClock, doFetch);
  let session: FocusSession | null = null;
  if (link.sessionId !== "") {
    session = await read(link.sessionId);
    if (!session) return { status: "error" };
  }
  let found = await loadFocusBlock(session?.taskId ?? link.taskId, now, settings, doFetch);
  if (found.status === "error") return found;
  if (!session) {
    const blockTask = found.status === "ready" ? found.block.taskId : null;
    // null looks through every task in progress today or yesterday; a link that names a task keeps to it.
    const asked = link.taskId ? [link.taskId] : [blockTask, null];
    for (const taskId of new Set(asked)) {
      const running = await findRunningSession(taskId, now, doFetch);
      if (running.status === "error") return { status: "error" };
      if (running.status === "found") {
        session = await read(running.sessionId);
        if (!session) return { status: "error" };
        break;
      }
    }
  }
  if (session && (found.status !== "ready" || found.block.taskId !== session.taskId)) {
    // The session may belong to another block of today than the one picked above.
    const other = await loadFocusBlock(session.taskId, now, settings, doFetch);
    if (other.status === "ready" && other.block.taskId === session.taskId) found = other;
    else {
      const own = await loadTaskBlock(session.taskId, session, now, settings.timeZone, doFetch);
      // Another block must never stand in for the task the session belongs to.
      if (!own) return { status: "error" };
      found = own;
    }
  } else if (
    !session &&
    link.taskId &&
    (found.status !== "ready" || found.block.taskId !== link.taskId)
  ) {
    // Nor for the task the link names.
    const own = await loadTaskBlock(link.taskId, null, now, settings.timeZone, doFetch);
    if (!own) return { status: "error" };
    found = own;
  } else if (!session && link.taskId && found.status === "ready" && found.block.ended) {
    // A missed block says only that its time is over: an open task can still be started.
    if (await loadTaskOpen(link.taskId, now, settings.timeZone, doFetch)) {
      found = { ...found, startAllowed: true, block: { ...found.block, ended: false } };
    }
  }
  return found.status === "ready" ? { ...found, session } : found;
}

export type RestartResult =
  Extract<FocusTarget, { status: "ready" }> | { status: "closed" } | { status: "error" };

/**
 * "Start a new session": reads the task again and starts nothing. An open task reads "Not started"
 * with Start, even when its window has passed; a session started elsewhere is shown as it is.
 */
export async function loadRestart(
  taskId: string,
  now: Date,
  settings: FocusSettings,
  doFetch: FetchLike = fetch,
): Promise<RestartResult> {
  const target = await loadFocusTarget({ sessionId: "", taskId }, now, settings, doFetch);
  if (target.status !== "ready") return { status: "error" };
  if (target.session) return target;
  if (!(await loadTaskOpen(taskId, now, settings.timeZone, doFetch))) return { status: "closed" };
  return { ...target, startAllowed: true, block: { ...target.block, ended: false } };
}

/**
 * Pomodoro n / m and the two tiles. Null and "–" mean unknown: an ended card whose session cannot
 * be read has no number to show, while a block that has not started has simply counted nothing.
 */
export function cardNumbers(
  state: FocusState,
  session: FocusSession | null,
  block: Pick<FocusBlock, "pomodoroIndex" | "pomodoroCount"> | null,
  summary: { distractions: number; faultPoints: number } | null,
): { pomodoroText: string; distractions: number | null; faultPoints: number | null } {
  if (state === "ended" && !session) {
    return { pomodoroText: "–", distractions: null, faultPoints: null };
  }
  const place = session ?? block ?? { pomodoroIndex: 1, pomodoroCount: 1 };
  // A break already names the pomodoro that comes next.
  const index =
    session?.phase === "break"
      ? Math.min(place.pomodoroIndex + 1, place.pomodoroCount)
      : place.pomodoroIndex;
  return {
    pomodoroText: `${index} / ${place.pomodoroCount}`,
    distractions: summary?.distractions ?? 0,
    faultPoints: summary?.faultPoints ?? 0,
  };
}

/**
 * The clock, the ring and the Pomodoro bar. In a break the clock stands at the full length of the
 * next pomodoro (`schedule.pomodoro_work_minutes`), and the bar keeps the finished part.
 */
export function timerPicture(
  session: FocusSession | null,
  remainingSeconds: number,
  workMinutes: number,
): { clockSeconds: number; fraction: number; percent: number } {
  const full = { clockSeconds: workMinutes * 60, fraction: 1 };
  if (!session) return { ...full, percent: 0 };
  if (session.phase === "break") return { ...full, percent: sessionPercent(session, 0) };
  const percent = sessionPercent(session, remainingSeconds);
  if (session.phase === "done") return { ...full, percent };
  return {
    clockSeconds: remainingSeconds,
    fraction: ringFraction(remainingSeconds, session.durationMinutes),
    percent,
  };
}

// ---------------------------------------------------------------------------------------------
// Summary and log
// ---------------------------------------------------------------------------------------------

type Summary = Extract<z.infer<typeof SessionSummaryResponseSchema>, { ok: true }>["data"];
export type SummaryEntry = Summary["log"][number];

/** Distractions, fault points and the log of a session; null when the route cannot answer. */
export async function loadSummary(
  sessionId: string,
  doFetch: FetchLike = fetch,
): Promise<Summary | null> {
  try {
    const res = await doFetch(`/api/monitor/sessions/${encodeURIComponent(sessionId)}/summary`, {
      cache: "no-store",
    });
    const parsed = SessionSummaryResponseSchema.safeParse(await res.json());
    return res.ok && parsed.success && parsed.data.ok ? parsed.data.data : null;
  } catch {
    return null;
  }
}

export type LogTone = "good" | "warn" | "bad" | "info";
export interface LogLine {
  time: string;
  text: string;
  tone: LogTone;
}

const TONES: Partial<Record<SummaryEntry["kind"], LogTone>> = {
  session_started: "good",
  pomodoro_finished: "good",
  all_pomodoros_finished: "good",
  finished_early: "good",
  distraction: "warn",
  reason_given: "warn",
  nudge: "warn",
  stopped_with_reason: "warn",
  silence: "bad",
};

/** "HH:MM:SS" of an instant in the user's zone. */
function clockTime(iso: string, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: safeZone(zone),
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("hour")}:${get("minute")}:${get("second")}`;
}

/** One log row: local time, the text of the locale key, and the points of the entry. */
export function logLine(
  entry: SummaryEntry,
  locale: Locale,
  zone: string,
  breakMinutes: number = SETTINGS["schedule.pomodoro_break_minutes"].default,
  /** The camera is not used: no line may say it is. */
  noCamera = false,
): LogLine {
  const params: Record<string, string | number> = { ...entry.params, minutes: breakMinutes };
  if (typeof params.reasonKind === "string") {
    params.reasonKind = translate(locale, `focus.reason.${params.reasonKind}`);
  }
  let key = entry.messageKey;
  if (noCamera && entry.kind === "session_started") key = "focus.log.session_started_no_camera";
  // A pause of the work clock is the only break the log names as a pause.
  if (entry.params.breakKind === "schedule") {
    if (entry.kind === "break_started") key = "focus.log.paused";
    if (entry.kind === "break_ended") key = "focus.log.resumed";
  }
  // A reason or a silence names its points in the sentence itself.
  if (entry.faultPoints !== undefined) {
    params.points = entry.faultPoints;
    key += entry.faultPoints === 1 ? "_one" : "_other";
  }
  return {
    time: clockTime(entry.at, zone),
    text: translate(locale, key, params),
    tone: TONES[entry.kind] ?? "info",
  };
}

/** The log of a session as the screen lists it: newest first. */
export function sessionLog(
  entries: readonly SummaryEntry[],
  locale: Locale,
  settings: FocusSettings,
  monitored: boolean,
): LogLine[] {
  const noCamera = !usesCamera(settings.supervision, monitored);
  return entries
    .map((e) => logLine(e, locale, settings.timeZone, settings.breakMinutes, noCamera))
    .reverse();
}

// ---------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------

export type StartResult =
  { ok: true; session: FocusSession } | { ok: false; messageKey: "focus.action_failed" };

/** Starts the work clock of a task; `monitor` opens its session from the event (ADR 0087). */
export async function startSession(
  taskId: string,
  doFetch: FetchLike = fetch,
  clock: Clock = systemClock,
): Promise<StartResult> {
  const failed = { ok: false, messageKey: "focus.action_failed" } as const;
  try {
    const before = clock.now();
    const res = await doFetch("/api/sessions/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId }),
    });
    const parsed = StartSessionResponseSchema.safeParse(await res.json());
    if (!res.ok || !parsed.success || !parsed.data.ok) return failed;
    return { ok: true, session: toFocusSession(parsed.data.data.session, before, clock.now()) };
  } catch {
    return failed;
  }
}

/** "Ask for leave": stops the session and keeps the reason (Q-0029); not a leave request. */
export async function stopWithReason(
  sessionId: string,
  reason: ReasonKind,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  try {
    const res = await doFetch(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(StopSessionRequestSchema.parse({ reason })),
    });
    const parsed = StopSessionResponseSchema.safeParse(await res.json());
    return res.ok && parsed.success && parsed.data.ok;
  } catch {
    return false;
  }
}

/** "Finished early"; monitoring ends from the `session.ended` event (ADR 0087). */
export async function finishEarlyTask(
  taskId: string,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  try {
    const res = await doFetch(`/api/tasks/${encodeURIComponent(taskId)}/finish-early`, {
      method: "POST",
    });
    const parsed = FinishEarlyResponseSchema.safeParse(await res.json());
    return res.ok && parsed.success && parsed.data.ok;
  } catch {
    return false;
  }
}
