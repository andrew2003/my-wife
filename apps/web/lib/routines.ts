import {
  ApiErrorSchema,
  CancelRoutineLevelChangeResponseSchema,
  ChangeRoutineLevelResponseSchema,
  CreateRoutineRequestSchema,
  CreateRoutineResponseSchema,
  DeleteRoutineResponseSchema,
  ListRoutinesResponseSchema,
  RoutineCheckinMethodSchema,
  RoutineFaultTypeSchema,
  RoutineLevelSchema,
  UpdateRoutineRequestSchema,
  UpdateRoutineResponseSchema,
  WakeTodayResponseSchema,
  type FaultEntry,
  type RoutineCheckinMethod,
  type RoutineHeldField,
  type RoutineLevel,
  type RoutineView,
} from "@my-wife/contracts";
import type { z } from "zod";
import { loadTimeZone } from "./budget-overview";
import { loadFaultList } from "./budget-penalties";
import { localDayAndTime } from "./dashboard";
import type { RemarkFacts } from "./companion-facts";
import { shiftDay } from "./schedule-screen";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const LEVEL_ORDER: readonly RoutineLevel[] = RoutineLevelSchema.options;
export const START_LEVELS = CreateRoutineRequestSchema.shape.level.options;

/** Artboard order; the record makes a new contract value a type error here. */
const METHOD_RANK: Record<RoutineCheckinMethod, number> = {
  button: 0,
  photo_challenge: 1,
  web_activity: 2,
};

/** The methods the service can judge for a routine (decision MW-749, `isJudgedMethod` there). */
const isJudgedMethod = (routineId: string, method: RoutineCheckinMethod) =>
  routineId === "sleep"
    ? method === "web_activity"
    : method === "button" || (routineId === "wake" && method === "photo_challenge");

/**
 * The methods the edit panel offers: the judged ones plus the stored one, so an unrelated save
 * never changes it. Wake-up never offers `web_activity`, even as a stored value.
 */
export const checkinMethodsFor = (
  routineId: string,
  storedMethod: RoutineCheckinMethod,
): RoutineCheckinMethod[] =>
  RoutineCheckinMethodSchema.options
    .filter(
      (m) =>
        isJudgedMethod(routineId, m) ||
        (m === storedMethod && !(routineId === "wake" && m === "web_activity")),
    )
    .sort((a, b) => METHOD_RANK[a] - METHOD_RANK[b]);

export type CreateRoutineRequest = z.infer<typeof CreateRoutineRequestSchema>;
export type UpdateRoutineRequest = z.infer<typeof UpdateRoutineRequestSchema>;
export type WakeToday = NonNullable<
  Extract<z.infer<typeof WakeTodayResponseSchema>, { ok: true }>["data"]["wake"]
>;

export interface RoutinesData {
  timeZone: string;
  routines: RoutineView[];
  /** Null when no challenge was sent today or the read failed: the banner is hidden. */
  wake: WakeToday | null;
  /** Faults of the running week; null when the read failed, so no total is made up. */
  weekFaults: FaultEntry[] | null;
  allFaults: FaultEntry[] | null;
}

export type RoutinesResult =
  { status: "ready" | "empty"; data: RoutinesData } | { status: "error" };

export interface AddDraft {
  name: string;
  time: string;
  level: CreateRoutineRequest["level"];
}

/** The edit panel holds text; `editRequest` turns it into numbers and refuses bad input. */
export interface EditDraft {
  name: string;
  time: string;
  lead: string;
  grace: string;
  method: string;
  weight: string;
}

export interface RoutinesUi {
  addOpen: boolean;
  addDraft: AddDraft;
  editId: string | null;
  editDraft: EditDraft | null;
  /** Routine that waits for the confirmation of raising its level to Commit. */
  confirmId: string | null;
  /** The consent step of that confirmation; `errorKey` is a failed grant. */
  consent: { errorKey: string | null } | null;
  /** The consent step of the edit panel, shown while its draft has the photo method. */
  editConsent: { errorKey: string | null } | null;
  busy: boolean;
  /** `add` or a routine id whose last write failed. */
  errorId: string | null;
  /** Text of that failure; null is the plain save error. Set together with `errorId`. */
  errorKey: string | null;
}

export const EMPTY_DRAFT: AddDraft = { name: "", time: "", level: "remind" };
export const IDLE_UI: RoutinesUi = {
  addOpen: false,
  addDraft: EMPTY_DRAFT,
  editId: null,
  editDraft: null,
  confirmId: null,
  consent: null,
  editConsent: null,
  busy: false,
  errorId: null,
  errorKey: null,
};

async function readData<S extends z.ZodType<{ ok: boolean; data?: unknown }>>(
  doFetch: FetchLike,
  url: string,
  schema: S,
  init: RequestInit = { cache: "no-store" },
): Promise<(z.infer<S> & { ok: true })["data"] | null> {
  try {
    const res = await doFetch(url, init);
    if (!res.ok) return null;
    const parsed = schema.safeParse(await res.json());
    const body = parsed.success ? (parsed.data as { ok: boolean; data?: unknown }) : null;
    return body?.ok ? (body.data as (z.infer<S> & { ok: true })["data"]) : null;
  } catch {
    return null;
  }
}

/** Reads the screen. Only the routines are essential: the banner and faults fail alone. */
export async function loadRoutinesScreen(doFetch: FetchLike = fetch): Promise<RoutinesResult> {
  const [list, timeZone, wake, all] = await Promise.all([
    readData(doFetch, "/api/routines", ListRoutinesResponseSchema),
    loadTimeZone(doFetch),
    readData(doFetch, "/api/wake/today", WakeTodayResponseSchema),
    loadFaultList({ status: "all", week: null }, doFetch),
  ]);
  if (!list) return { status: "error" };
  const firstDay = list.routines[0]?.week[0]?.date;
  const week = firstDay ? await loadFaultList({ status: "all", week: firstDay }, doFetch) : null;
  return {
    status: list.routines.length === 0 ? "empty" : "ready",
    data: {
      timeZone,
      routines: list.routines,
      wake: wake?.wake ?? null,
      weekFaults: week?.ok ? week.faults : null,
      allFaults: all.ok ? all.faults : null,
    },
  };
}

const ROUTINE_FAULT_TYPES: readonly string[] = RoutineFaultTypeSchema.options;

/** A fault waived down to nothing is not a fault of the routine any more. */
const counts = (f: FaultEntry) =>
  ROUTINE_FAULT_TYPES.includes(f.type) && !(f.status === "final" && f.points === 0);

export interface FaultSummaryView {
  weekPoints: number | null;
  /** The newest earlier week that has a routine fault; null when there is none or unknown. */
  earlier: { firstDay: string; faults: FaultEntry[] } | null;
}

export function faultSummary(data: RoutinesData): FaultSummaryView {
  const firstDay = data.routines[0]?.week[0]?.date ?? "";
  const weekPoints = data.weekFaults
    ? data.weekFaults.filter(counts).reduce((sum, f) => sum + f.points, 0)
    : null;
  const older = (data.allFaults ?? []).filter(
    (f) => counts(f) && !!f.weekFirstDay && f.weekFirstDay < firstDay,
  );
  const newest = older.reduce(
    (max, f) => ((f.weekFirstDay as string) > max ? (f.weekFirstDay as string) : max),
    "",
  );
  if (!newest) return { weekPoints, earlier: null };
  const faults = older
    .filter((f) => f.weekFirstDay === newest)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  return { weekPoints, earlier: { firstDay: newest, faults } };
}

/** The held fields by the local day their new values take effect, earliest first. */
export function heldByDay(
  routine: RoutineView,
  timeZone: string,
): { day: string; fields: RoutineHeldField[] }[] {
  const days = new Map<string, RoutineHeldField[]>();
  for (const { field, effectiveFrom } of routine.heldChanges) {
    const { day } = localDayAndTime(new Date(effectiveFrom), timeZone);
    days.set(day, [...(days.get(day) ?? []), field]);
  }
  return [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, fields]) => ({ day, fields }));
}

export type LevelAction =
  | { type: "none" }
  | { type: "cancel" }
  | { type: "confirm" }
  | { type: "change"; from: RoutineLevel; to: RoutineLevel };

/** What a press on a level button does; raising to Commit asks first (spec 60 section 8). */
export function pickLevel(routine: RoutineView, to: RoutineLevel): LevelAction {
  if (to === routine.level) return { type: routine.pendingChange ? "cancel" : "none" };
  if (to === routine.pendingChange?.to) return { type: "none" };
  if (to === "commit") return { type: "confirm" };
  return { type: "change", from: routine.level, to };
}

/** The request of the add form, or null while the name or the time is missing. */
export function addRequest(draft: AddDraft): CreateRoutineRequest | null {
  const parsed = CreateRoutineRequestSchema.safeParse(draft);
  return parsed.success ? parsed.data : null;
}

export function editDraftOf(routine: RoutineView, shownName: string): EditDraft {
  const { method } = routine.commit;
  return {
    name: shownName,
    time: routine.time,
    lead: String(routine.leadMinutes),
    grace: String(routine.commit.graceMinutes),
    // The server counts a stored method that wake-up refuses as the photo challenge.
    method: checkinMethodsFor(routine.id, method).includes(method) ? method : "photo_challenge",
    weight: String(routine.commit.faultWeight),
  };
}

const wholeNumber = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text) : NaN);

/**
 * Only the changed fields; `{}` when nothing changed and null when a field is not valid. The
 * name is compared with the shown one, so an untouched starter keeps its localized name.
 */
export function editRequest(
  routine: RoutineView,
  shownName: string,
  draft: EditDraft,
): UpdateRoutineRequest | null {
  const parsed = UpdateRoutineRequestSchema.safeParse({
    name: draft.name,
    time: draft.time,
    leadMinutes: wholeNumber(draft.lead),
    commit: {
      method: draft.method,
      graceMinutes: wholeNumber(draft.grace),
      faultWeight: wholeNumber(draft.weight),
    },
  });
  if (!parsed.success) return null;
  const next = parsed.data;
  const commit: NonNullable<UpdateRoutineRequest["commit"]> = {};
  const was = routine.commit;
  if (next.commit?.method !== was.method) commit.method = next.commit?.method;
  if (next.commit?.graceMinutes !== was.graceMinutes) {
    commit.graceMinutes = next.commit?.graceMinutes;
  }
  if (next.commit?.faultWeight !== was.faultWeight) commit.faultWeight = next.commit?.faultWeight;
  return {
    ...(next.name !== shownName ? { name: next.name } : {}),
    ...(next.time !== routine.time ? { time: next.time } : {}),
    ...(next.leadMinutes !== routine.leadMinutes ? { leadMinutes: next.leadMinutes } : {}),
    ...(Object.keys(commit).length > 0 ? { commit } : {}),
  };
}

async function write<S extends z.ZodType<{ ok: boolean; data?: unknown }>>(
  doFetch: FetchLike,
  method: "POST" | "PUT" | "DELETE",
  url: string,
  schema: S,
  body?: unknown,
): Promise<boolean> {
  const init: RequestInit = {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  };
  return (await readData(doFetch, url, schema, init)) !== null;
}

const routineUrl = (id: string) => `/api/routines/${encodeURIComponent(id)}`;

export const createRoutine = (body: CreateRoutineRequest, doFetch: FetchLike = fetch) =>
  write(doFetch, "POST", "/api/routines", CreateRoutineResponseSchema, body);

export const deleteRoutine = (id: string, doFetch: FetchLike = fetch) =>
  write(doFetch, "DELETE", routineUrl(id), DeleteRoutineResponseSchema);

export type SaveOutcome = "changed" | "consent_required" | "method_not_allowed" | "failed";

const CONSENT_REFUSAL = "schedule.wake_photo_consent_required";
const METHOD_REFUSAL = "schedule.method_not_allowed";

/** The text of a failed write when it has its own, else null for the plain save error. */
export const saveErrorKey = (outcome: SaveOutcome): string | null =>
  outcome === "method_not_allowed" ? "routines.error.method_not_allowed" : null;

/** A write that the server may refuse for a reason told apart (consent, check-in method). */
async function consentGatedWrite(
  doFetch: FetchLike,
  method: "POST" | "PUT",
  url: string,
  schema: z.ZodType<{ ok: boolean }>,
  body: unknown,
): Promise<SaveOutcome> {
  try {
    const res = await doFetch(url, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const answer: unknown = await res.json();
    const parsed = schema.safeParse(answer);
    if (res.ok && parsed.success && parsed.data.ok) return "changed";
    const refusal = ApiErrorSchema.safeParse((answer as { error?: unknown } | null)?.error);
    if (res.status === 409 && refusal.data?.code === CONSENT_REFUSAL) return "consent_required";
    return refusal.data?.code === METHOD_REFUSAL ? "method_not_allowed" : "failed";
  } catch {
    return "failed";
  }
}

export const updateRoutine = (id: string, body: UpdateRoutineRequest, doFetch: FetchLike = fetch) =>
  consentGatedWrite(doFetch, "PUT", routineUrl(id), UpdateRoutineResponseSchema, body);

export const changeLevel = (
  routineId: string,
  from: RoutineLevel,
  to: RoutineLevel,
  doFetch: FetchLike = fetch,
) =>
  consentGatedWrite(
    doFetch,
    "POST",
    "/api/routines/level-changes",
    ChangeRoutineLevelResponseSchema,
    { routineId, from, to },
  );

export const cancelLevelChange = (routineId: string, doFetch: FetchLike = fetch) =>
  write(
    doFetch,
    "DELETE",
    `/api/routines/level-changes/${encodeURIComponent(routineId)}`,
    CancelRoutineLevelChangeResponseSchema,
  );

/** `DD – DD/MM`, or `DD/MM – DD/MM` when the week crosses a month. */
export function weekLabel(firstDay: string): string {
  const dayMonth = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
  const from = dayMonth(firstDay);
  const to = dayMonth(shiftDay(firstDay, 6));
  return `${from.slice(3) === to.slice(3) ? from.slice(0, 2) : from} – ${to}`;
}

const DAY_MINUTES = 24 * 60;

/** `HH:MM` moved earlier by some minutes, wrapping over midnight. */
function minutesBefore(time: string, minutes: number): string {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const at = (((h * 60 + m - minutes) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(at / 60))}:${pad(at % 60)}`;
}

/**
 * Facts of the companion remark: the wake-up streak and the local time of the bedtime reminder.
 * Null when no bedtime reminder goes out, so the service answers with its fallback.
 */
export function routinesRemarkFacts(routines: readonly RoutineView[]): RemarkFacts | null {
  const sleep = routines.find((r) => r.id === "sleep");
  if (!sleep || sleep.level === "off") return null;
  return {
    wakeStreak: routines.find((r) => r.id === "wake")?.streak ?? 0,
    bedtimeReminder: minutesBefore(sleep.inForce.time, sleep.leadMinutes),
  };
}

export async function loadRoutinesRemarkFacts(
  doFetch: FetchLike = fetch,
): Promise<RemarkFacts | null> {
  const list = await readData(doFetch, "/api/routines", ListRoutinesResponseSchema);
  return list ? routinesRemarkFacts(list.routines) : null;
}
