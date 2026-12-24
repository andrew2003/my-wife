import {
  ActionItemsResponseSchema,
  ApiErrorSchema,
  CompleteTaskResponseSchema,
  type ActionItem,
  type ActionItemKind,
} from "@my-wife/contracts";
import type { Overview } from "./budget-overview";
import { localDayAndTime } from "./dashboard";
import { translate, type Locale } from "./i18n";
import { formatVnd } from "./money-input";
import {
  blockKind,
  chipKey,
  localHm,
  secondsLeft,
  shiftDay,
  type DayBlock,
  type Loadable,
  type RowKind,
  type Text,
} from "./schedule-screen";
import { formatRemaining } from "./countdown";

/** What the Home screen shows, decided here (pure, the clock is a parameter) so it is testable. */

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const byStart = (blocks: DayBlock[]) =>
  blocks.slice().sort((a, b) => a.start.localeCompare(b.start));
const text = (key: string, params: Text["params"] = {}): Text => ({ key, params });

export interface WheelRow {
  id: string;
  time: string;
  title: string;
  sub: Text;
  chip: Text;
  tone: RowKind;
  /** The row the wheel is centred on. */
  centre: boolean;
  /** Occurrence id to mark done, or null when the row is not a button. */
  completeId: string | null;
}

const onLeave = ({ occurrence }: DayBlock) =>
  occurrence.state === "leave_requested" || occurrence.state === "leave_granted";

function subLine(block: DayBlock, zone: string): Text {
  const { occurrence: occ } = block;
  if (onLeave(block)) return text("schedule.note.leave_requested");
  const done = blockKind(occ.state) === "done";
  const late = occ.minutesLate ?? 0;
  // A task done late keeps saying how late it was; a routine only until it is done.
  if (late > 0 && (!done || block.type === "task"))
    return text("schedule.note.late", { minutes: late });
  const routine = occ.routine;
  if (block.type === "routine_block" || routine) {
    if (done) return text(late === 0 ? "schedule.note.routine_on_time" : "schedule.note.routine");
    if (routine?.checkinKind === "reminder_only") return text("schedule.note.routine_reminder");
    if (routine?.reminderAt && routine.checkinKind !== "wake_photo")
      return text("schedule.note.reminder_at", { time: localHm(routine.reminderAt, zone) });
    return text("schedule.note.routine");
  }
  if (block.monitored) return text("home.note.monitored", { start: block.start, end: block.end });
  const minutes = Math.round((Date.parse(occ.endsAt) - Date.parse(occ.startsAt)) / 60_000);
  return text("schedule.note.minutes", { minutes });
}

/** `isToday`: the loaded day is the current day in `zone`. */
export function wheelRows(blocks: DayBlock[], zone: string, isToday: boolean): WheelRow[] {
  const sorted = byStart(blocks);
  const centre =
    sorted.find((b) => b.occurrence.state === "in_progress") ??
    sorted.find((b) => b.occurrence.state === "upcoming");
  return sorted.map((block) => {
    const { occurrence: occ } = block;
    const tone = blockKind(occ.state);
    return {
      id: block.id,
      time: block.start,
      title: block.name,
      sub: subLine(block, zone),
      chip: text(chipKey(occ.state)),
      tone,
      centre: block === centre,
      // A missed task can still be marked done on its own day (Q-0024 A). A leave turns the plan
      // task into a skipped one, which the server refuses.
      completeId:
        block.type === "task" &&
        (occ.state === "upcoming" ||
          occ.state === "in_progress" ||
          (occ.state === "missed" && isToday))
          ? occ.id
          : null,
    };
  });
}

export interface DayProgress {
  done: number;
  total: number;
  percent: number;
}

export function dayProgress(blocks: DayBlock[]): DayProgress {
  const done = blocks.filter((b) => blockKind(b.occurrence.state) === "done").length;
  const total = blocks.length;
  return { done, total, percent: total === 0 ? 0 : Math.round((done / total) * 100) };
}

/** The progress with the ticks the server saved, whether or not the loaded day shows them yet. */
export function progressAfter(blocks: DayBlock[], saved: ReadonlySet<string>): DayProgress {
  return dayProgress(
    blocks.map((b) =>
      b.occurrence.id !== null && saved.has(b.occurrence.id)
        ? { ...b, occurrence: { ...b.occurrence, state: "done" as const } }
        : b,
    ),
  );
}

/** The running monitored block, else the next upcoming monitored one. */
export function nextBlock(blocks: DayBlock[]): DayBlock | null {
  const monitored = byStart(blocks).filter((b) => b.monitored);
  return (
    monitored.find((b) => b.occurrence.state === "in_progress") ??
    monitored.find((b) => b.occurrence.state === "upcoming") ??
    null
  );
}

export interface NextUp {
  title: string;
  range: Text;
  /** Time left to the end of the block. */
  count: string;
  href: string | null;
}

export function nextUp(
  block: DayBlock | null,
  nowMs: number,
  camera: { hasCamera: boolean; supervision: string },
): NextUp | null {
  if (!block) return null;
  // The same rule as the schedule screen: a device camera and full supervision.
  const withCamera = camera.hasCamera && camera.supervision === "full";
  const id = block.occurrence.id;
  return {
    title: block.name,
    range: text(withCamera ? "home.next.camera" : "home.next.range", {
      start: block.start,
      end: block.end,
    }),
    count: formatRemaining(secondsLeft(block, nowMs)),
    href: id ? `/schedule/focus?taskId=${encodeURIComponent(id)}` : null,
  };
}

/** The facts of the remark: the text may only state numbers found here. */
export function homeFacts(blocks: DayBlock[]): Record<string, string | number> {
  const { done, total } = dayProgress(blocks);
  const next = nextBlock(blocks);
  const facts: Record<string, string | number> = { tasksDone: done, tasksToday: total };
  if (!next) return facts;
  // On the hour the start is a plain number, so a sentence may say "at 9".
  const [hour, minute] = next.start.split(":");
  return { ...facts, nextBlock: next.name, nextStart: minute === "00" ? Number(hour) : next.start };
}

/** The reaction to a tick the server saved. */
export function reactionText(
  locale: Locale,
  title: string,
  progress: DayProgress,
): { text: string; allDone: boolean } {
  const allDone = progress.done >= progress.total;
  return {
    text: translate(locale, allDone ? "home.reaction.all_done" : "home.reaction.done", { title }),
    allDone,
  };
}

const COMPLETE_REFUSALS: Readonly<Record<string, string>> = {
  "schedule.task_not_in_plan": "home.error.task_not_in_plan",
  "schedule.task_invalid_state": "home.error.task_invalid_state",
  "schedule.task_subtasks_open": "home.error.task_subtasks_open",
};

export type CompleteResult = { ok: true } | { ok: false; errorKey: string };

export async function completeTask(
  occurrenceId: string,
  doFetch: FetchLike = fetch,
): Promise<CompleteResult> {
  const failed = { ok: false, errorKey: "home.error.complete" } as const;
  try {
    const res = await doFetch("/api/tasks/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: occurrenceId }),
    });
    const body: unknown = await res.json();
    if (!res.ok) {
      const refusal = ApiErrorSchema.safeParse((body as { error?: unknown } | null)?.error);
      const errorKey = refusal.success ? COMPLETE_REFUSALS[refusal.data.code] : undefined;
      return errorKey ? { ok: false, errorKey } : failed;
    }
    const parsed = CompleteTaskResponseSchema.safeParse(body);
    return parsed.success && parsed.data.ok ? { ok: true } : failed;
  } catch {
    return failed;
  }
}

export interface BudgetCard {
  week: number;
  weeks: number;
  total: string;
  limit: string;
  /** Share of the week limit already spent; a display ratio, no money is computed. */
  percent: number;
}

export function budgetCard(overview: Overview): BudgetCard {
  const { weekSpentVnd, weekLimitVnd } = overview;
  return {
    week: overview.weekIndex,
    weeks: overview.cycle.weeks,
    total: formatVnd(overview.cycleTotalVnd),
    limit: formatVnd(weekLimitVnd),
    percent: weekLimitVnd > 0 ? Math.min(100, Math.round((weekSpentVnd / weekLimitVnd) * 100)) : 0,
  };
}

export async function loadActionItems(doFetch: FetchLike = fetch): Promise<Loadable<ActionItem[]>> {
  try {
    const res = await doFetch("/api/notify/action-items", { cache: "no-store" });
    if (!res.ok) return { status: "error" };
    const parsed = ActionItemsResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return { status: "error" };
    return { status: "ready", data: parsed.data.data.items };
  } catch {
    return { status: "error" };
  }
}

/** The old faults, penalties and anomaly pages are tabs of the budget now (MW-278, MW-277). */
export function homeLink(link: string): string {
  const path = link.split(/[?#]/)[0] ?? "";
  if (path === "/anomalies") return "/budget?tab=unusual";
  return path === "/penalties" || path === "/faults" ? "/budget?tab=penalties" : link;
}

const AREAS: readonly (readonly [string, string])[] = [
  ["/budget/sheet", "home.area.budget_sheet"],
  ["/budget", "home.area.budget"],
  ["/anomalies", "home.area.budget"],
  ["/penalties", "home.area.budget"],
  ["/faults", "home.area.budget"],
  ["/debts", "home.area.budget"],
  ["/schedule", "home.area.schedule"],
  ["/settings", "home.area.settings"],
  ["/routines", "home.area.routines"],
  ["/inbox", "home.area.messages"],
];

/**
 * Locale key of the area chip of a link, matched by whole path segments. A budget item whose link
 * names no budget area (a receipt, its question) is still chipped Budget.
 */
export function areaKey(link: string, ownerService?: ActionItem["ownerService"]): string | null {
  const path = link.split(/[?#]/)[0] ?? "";
  const found = AREAS.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
  const key = found ? found[1] : null;
  return ownerService === "budget" && (key === null || key === "home.area.messages")
    ? "home.area.budget"
    : key;
}

const OWN_CTA: ReadonlySet<ActionItemKind> = new Set<ActionItemKind>([
  "transaction_unassigned",
  "task_late",
  "penalty_due",
  "commitment_unsigned",
  "calendar_not_connected",
  "setup_incomplete",
]);

export const dayMonth = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/** `...Vnd` params read as money and `...Date` params as `DD/MM`. */
export function titleParams(
  params: ActionItem["title"]["params"],
): Record<string, string | number> {
  return Object.fromEntries(
    Object.entries(params).map(([name, value]) => {
      if (name.endsWith("Vnd") && typeof value === "number") return [name, formatVnd(value)];
      if (name.endsWith("Date") && /^\d{4}-\d{2}-\d{2}/.test(String(value)))
        return [name, dayMonth(String(value))];
      return [name, typeof value === "boolean" ? String(value) : value];
    }),
  );
}

export interface TodoRow {
  id: string;
  link: string;
  urgent: boolean;
  areaKey: string | null;
  time: Text;
  title: string;
  ctaKey: string;
}

/** Locale key of the button of an item; kinds without their own words share "Open". */
export const ctaKey = (kind: ActionItemKind) =>
  `home.todo.cta.${OWN_CTA.has(kind) ? kind : "open"}`;

/** Urgent rows first, then the newest opened. */
export function byUrgencyThenNewest(a: ActionItem, b: ActionItem): number {
  return Number(b.urgent) - Number(a.urgent) || Date.parse(b.openedAt) - Date.parse(a.openedAt);
}

/** The rows of the Home card. */
export function todoRows(items: ActionItem[], now: Date, zone: string, locale: Locale): TodoRow[] {
  const today = localDayAndTime(now, zone).day;
  const yesterday = shiftDay(today, -1);
  return items
    .slice()
    .sort(byUrgencyThenNewest)
    .map((entry) => {
      const opened = localDayAndTime(new Date(entry.openedAt), zone);
      const title = translate(locale, entry.title.key, titleParams(entry.title.params));
      return {
        // Unique: a producer reports each of its items by kind and reference.
        id: `${entry.ownerService}:${entry.kind}:${entry.ref}`,
        link: homeLink(entry.link),
        urgent: entry.urgent,
        areaKey: areaKey(homeLink(entry.link), entry.ownerService),
        time:
          opened.day === today
            ? text("home.todo.today", { time: opened.time })
            : opened.day === yesterday
              ? text("home.todo.yesterday", { time: opened.time })
              : text("home.todo.date", { date: dayMonth(opened.day) }),
        title: title === entry.title.key ? translate(locale, "inbox.message_unavailable") : title,
        ctaKey: ctaKey(entry.kind),
      };
    });
}
