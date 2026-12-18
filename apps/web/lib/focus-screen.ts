import {
  GetSettingsResponseSchema,
  SessionSummaryResponseSchema,
  SETTINGS,
  StartSessionResponseSchema,
  type ReasonKindSchema,
} from "@my-wife/contracts";
import { z } from "zod";
import { systemClock, type Clock } from "./countdown";
import { localDayAndTime } from "./dashboard";
import { toFocusSession, type FocusSession } from "./focus-session";
import { translate, type Locale } from "./i18n";
import { loadDay, safeZone, type DayBlock } from "./schedule-screen";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type ReasonKind = z.infer<typeof ReasonKindSchema>;

/** The four reasons the artboard draws, in its order; "urgent phone call" is `interruption`. */
export const URGENT_REASONS: readonly ReasonKind[] = ["restroom", "interruption", "water", "other"];

export type FocusState = "idle" | "focusing" | "paused" | "break" | "ended" | "away";
export type ActionId = "start" | "pause" | "resume" | "finish" | "leave" | "restart";

/** Which of the six states the artboard draws the screen is in. */
export function focusState(input: { session: FocusSession | null; away: boolean }): FocusState {
  const { session, away } = input;
  if (!session) return "idle";
  if (session.phase === "done") return "ended";
  if (away) return "away";
  if (session.pause !== null) return "paused";
  return session.phase === "break" ? "break" : "focusing";
}

export interface StateView {
  /** Locale keys of the state chip, the clock note and the camera chip and note. */
  chip: string;
  note: string;
  actions: ActionId[];
  cameraChip: string;
  cameraNote: string;
  /** Tone of the state chip. */
  tone: "neutral" | "success" | "warning" | "danger" | "primary";
}

/** The table of `docs/web-data-map.md`, "Focus session": chip, clock note, actions, camera. */
export function stateView(state: FocusState, startAllowed: boolean): StateView {
  const start = startAllowed;
  switch (state) {
    case "idle":
      return {
        chip: "focus.state.idle",
        note: "focus.note.idle",
        actions: start ? ["start"] : [],
        cameraChip: "focus.camera.off",
        cameraNote: "focus.camera.note.idle",
        tone: "neutral",
      };
    case "focusing":
      return {
        chip: "focus.state.focusing",
        note: "focus.note.running",
        actions: ["pause", "finish", "leave"],
        cameraChip: "focus.camera.sees",
        cameraNote: "focus.camera.note.sees",
        tone: "success",
      };
    case "paused":
    case "break":
      return {
        chip: state === "paused" ? "focus.state.paused" : "focus.state.break",
        note: "focus.note.running",
        actions: ["resume", "leave"],
        cameraChip: "focus.camera.paused",
        cameraNote: "focus.camera.note.paused",
        tone: "warning",
      };
    case "ended":
      return {
        chip: "focus.state.ended",
        note: "focus.note.ended",
        actions: start ? ["restart"] : [],
        cameraChip: "focus.camera.paused",
        cameraNote: "focus.camera.note.paused",
        tone: "primary",
      };
    case "away":
      return {
        chip: "focus.state.away",
        note: "focus.note.running",
        actions: ["pause", "finish", "leave"],
        cameraChip: "focus.camera.none",
        cameraNote: "focus.camera.note.none",
        tone: "danger",
      };
  }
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
}

export interface PickedBlock {
  block: DayBlock;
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
      const open =
        named.occurrence.state === "in_progress" || named.occurrence.state === "upcoming";
      return { block: named, startAllowed: open };
    }
  }
  const monitored = blocks
    .filter((b) => b.monitored && b.occurrence.id !== null)
    .sort((a, b) => a.start.localeCompare(b.start));
  const now = monitored.find((b) => b.occurrence.state === "in_progress");
  if (now) return { block: now, startAllowed: true };
  const next = monitored.find((b) => b.occurrence.state === "upcoming");
  return next ? { block: next, startAllowed: false } : null;
}

export interface FocusSettings {
  timeZone: string;
  /** `monitor.supervision_level`; only `full` uses the camera. */
  supervision: string;
  /** `schedule.pomodoro_work_minutes`. */
  workMinutes: number;
}

/** The three settings of the screen, each with its registry default when unreadable. */
export async function loadFocusSettings(doFetch: FetchLike = fetch): Promise<FocusSettings> {
  const fallback: FocusSettings = {
    timeZone: SETTINGS["calendar.time_zone"].default,
    supervision: SETTINGS["monitor.supervision_level"].default,
    workMinutes: SETTINGS["schedule.pomodoro_work_minutes"].default,
  };
  try {
    const res = await doFetch("/api/settings", { cache: "no-store" });
    const parsed = GetSettingsResponseSchema.safeParse(await res.json());
    if (!res.ok || !parsed.success || !parsed.data.ok) return fallback;
    const v = parsed.data.data.values;
    const zone = v["calendar.time_zone"];
    const level = v["monitor.supervision_level"];
    const minutes = v["schedule.pomodoro_work_minutes"];
    return {
      timeZone: typeof zone === "string" ? safeZone(zone) : fallback.timeZone,
      supervision: typeof level === "string" ? level : fallback.supervision,
      workMinutes: typeof minutes === "number" && minutes > 0 ? minutes : fallback.workMinutes,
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
    },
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
export function logLine(entry: SummaryEntry, locale: Locale, zone: string): LogLine {
  const params: Record<string, string | number> = { ...entry.params };
  if (typeof params.reasonKind === "string") {
    params.reasonKind = translate(locale, `focus.reason.${params.reasonKind}`).toLowerCase();
  }
  let text = translate(locale, entry.messageKey, params);
  if (entry.faultPoints !== undefined) {
    const key = entry.faultPoints === 1 ? "focus.log.points_one" : "focus.log.points_other";
    text += ` ${translate(locale, key, { points: entry.faultPoints })}`;
  }
  return { time: clockTime(entry.at, zone), text, tone: TONES[entry.kind] ?? "info" };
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
      body: JSON.stringify({ reason }),
    });
    return res.ok;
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
    // Only the verdict matters here; the shape of the answer is the gateway contract test's job.
    const parsed = z.object({ ok: z.boolean() }).safeParse(await res.json());
    return res.ok && parsed.success && parsed.data.ok;
  } catch {
    return false;
  }
}
