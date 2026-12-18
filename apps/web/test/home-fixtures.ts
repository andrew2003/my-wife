import type { ActionItem, ActionItemKind } from "@my-wife/contracts";
import type { DayBlock } from "../lib/schedule-screen";

export const ZONE = "Asia/Ho_Chi_Minh";
/** Saturday 28 November 2026, 09:35 in the zone above. */
export const NOW_MS = Date.parse("2026-11-28T02:35:00.000Z");

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
let seq = 0;
const utc = (hm: string) => new Date(Date.parse(`2026-11-28T${hm}:00.000+07:00`)).toISOString();

export interface BlockSpec {
  name?: string;
  start?: string;
  end?: string;
  state?: DayBlock["occurrence"]["state"];
  monitored?: boolean;
  minutesLate?: number | null;
  routine?: DayBlock["occurrence"]["routine"];
}

export function block(spec: BlockSpec = {}): DayBlock {
  const start = spec.start ?? "09:00";
  const end = spec.end ?? "10:00";
  seq += 1;
  return {
    id: uuid(seq),
    start,
    end,
    name: spec.name ?? "Block",
    type: spec.routine ? "routine_block" : "task",
    displayType: spec.routine ? "routine" : "work",
    monitored: spec.monitored ?? false,
    repeatDays: [],
    locked: true,
    pendingChange: null,
    occurrence: {
      id: uuid(seq + 1000),
      state: spec.state ?? "upcoming",
      startsAt: utc(start),
      endsAt: utc(end),
      minutesLate: spec.minutesLate ?? null,
      routine: spec.routine ?? null,
      pomodoroIndex: null,
      pomodoroCount: null,
    },
  };
}

const routine = (
  checkinKind: "wake_photo" | "button" | "reminder_only",
  reminderAt: string | null = null,
) => ({ routineId: "r", checkinKind, reminderAt });

let cached: DayBlock[] | undefined;
/** The six rows of the `Dashboard` artboard. */
export function blocks(): DayBlock[] {
  cached ??= [
    block({
      name: "Wake up and take a photo",
      start: "06:30",
      end: "06:45",
      state: "done",
      minutesLate: 0,
      routine: routine("wake_photo"),
    }),
    block({
      name: "Review the weekly plan",
      start: "08:30",
      end: "08:50",
      state: "missed",
      minutesLate: 20,
    }),
    block({
      name: "Deep work block",
      start: "09:00",
      end: "10:30",
      state: "in_progress",
      monitored: true,
    }),
    block({ name: "Lunch", start: "12:00", end: "13:00", routine: routine("reminder_only") }),
    block({ name: "Study English", start: "14:00", end: "15:00" }),
    block({
      name: "Go to bed",
      start: "23:00",
      end: "23:30",
      routine: routine("button", utc("22:30")),
    }),
  ];
  return cached;
}

export function item(
  kind: ActionItemKind,
  openedAt: string,
  link: string,
  urgent: boolean,
  title: ActionItem["title"] = { key: "identity.action.setup_questions", params: {} },
): ActionItem {
  seq += 1;
  return {
    kind,
    ownerService: "identity",
    ref: `ref-${seq}`,
    title,
    openedAt,
    dueAt: null,
    link,
    urgent,
  };
}
