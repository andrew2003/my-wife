import { committedAfter, resolveCommitSettings } from "./routine-commit";
import { randomUUID } from "node:crypto";
import type { EventEnvelope, PhotoGrade } from "@my-wife/contracts";
import { RoutineLevelSchema, SETTINGS } from "@my-wife/contracts";
import { evaluateLateness, isDueForVerdict, isPastGrace, lateFromMs } from "./checkin-lateness";
import { waivedByOutage, type OutageDeps } from "./outages";
import type { PlanDeps } from "./plan";
import { wakeTimeOf } from "./routine-blocks";
import type { RoutineLevel, RoutineStore } from "./routines";
import { zoneParts, zoneSetting, zonedInstant } from "./review";

const MINUTE_MS = 60_000;
/**
 * Technical margin, two ticks of the wake job: a refusal of ai this close to the end of the photo
 * window may have no later run to be retried by.
 */
const LAST_RETRY_MARGIN_MS = 2 * MINUTE_MS;

/** A localized message by key; the chat layer renders it with the user's locale. */
export interface MessageRef {
  key: string;
  params: Record<string, string | number>;
}

export interface GeneratedChallenge extends MessageRef {
  challengeId: string;
}

export type WakeChallengeState = "sent" | "received" | "graded";

/** Result only; a photo never reaches this service. */
/** A photo notify reported as lost; `ai` may still have graded it (#1650). */
export interface LostPhoto {
  sentAt: string;
  /** Releasing this photo is what excused the morning. */
  gaveExcuse: boolean;
  inGrace: boolean;
}

export interface WakeChallenge {
  challengeId: string;
  userId: string;
  /** Wake time of that day (UTC ISO); lateness is measured against it. */
  wakeAt: string;
  sentAt: string;
  /** Message key of the challenge text; ai grades the photo against it. */
  challengeKey: string;
  /** Params of the challenge message, kept so the web can render the prompt. */
  challengeParams?: Record<string, string | number>;
  windowEndsAt: string;
  state: WakeChallengeState;
  /** Send time of the latest photo accepted inside the window. */
  receivedAt: string | null;
  grade: PhotoGrade | null;
  /** Our delay or our failure took the user's margin: this morning can never count as late. */
  excused?: boolean;
  /** When we accepted the held photo, on our clock; `receivedAt` is when the user sent it. */
  acceptedAt?: string;
  /** Released photos whose grade may still arrive. */
  lostPhotos?: LostPhoto[];
  /** A photo came that our side could not check: without a grade the morning stays neutral. */
  unchecked?: boolean;
  /** Grace in force when the challenge was sent; a later change of the settings does not move it. */
  graceMinutes?: number;
  /** Unclear photos so far; at `routine.wake_nudge_max` ai takes no further one. */
  unclearCount?: number;
  /** A photo in time that was not passed left no other attempt: no fault, a later pass keeps its lateness. */
  unclearExcused?: boolean;
  /** The `wake_late` deadline was decided on; it is never decided twice. */
  judged?: boolean;
  /** The `wake_late` report that went out, until it is taken back. */
  lateFault?: { occurredAt: string; minutesLate: number };
  /** ai refused the latest photo for a reason of the user; the challenge waits again. */
  refused?: "consent_required" | "key_unusable";
  /** ai takes no further photo of this challenge. */
  closed?: "unclear_limit";
  /**
   * Send time of the photo that closed the challenge, or when we heard of the limit with no photo
   * held. A photo sent later would never have been checked.
   */
  closedPhotoAt?: string;
  /** The I-am-up button replaced the photo at the retry limit; it is judged in its place. */
  buttonFallback?: boolean;
}

/** The day's photo challenge; none once the I-am-up button took its place. */
export function photoChallengeOf(
  store: WakeStore,
  userId: string,
  day: string,
): WakeChallenge | undefined {
  const c = store.forDay(userId, day);
  return c?.buttonFallback ? undefined : c;
}

/** True when nothing about this morning may count, neither as on time nor as late. */
export function isWakeNeutral(c: WakeChallenge): boolean {
  if (c.state === "received") return true;
  if (c.state === "graded" && c.grade === "pass") return false;
  if (c.excused || c.unclearExcused) return true;
  return c.unchecked === true && c.state !== "graded";
}

/** Minutes late of a passing photo; an excused morning is on time. */
function lateMinutesOf(c: WakeChallenge, receivedAt: string): number {
  if (c.excused) return 0;
  return Math.max(0, Math.floor((Date.parse(receivedAt) - Date.parse(c.wakeAt)) / MINUTE_MS));
}

/** Port: the Drizzle store replaces the in-memory one without touching the logic. */
export interface WakeStore {
  get(challengeId: string): WakeChallenge | undefined;
  put(challenge: WakeChallenge): void;
  /** The challenge of a user for a local date, if one was sent. */
  forDay(userId: string, day: string): WakeChallenge | undefined;
  putDay(userId: string, day: string, challengeId: string): void;
}

export function createMemoryWakeStore(): WakeStore {
  const byId = new Map<string, WakeChallenge>();
  const byDay = new Map<string, string>();
  return {
    get: (id) => byId.get(id),
    put: (c) => void byId.set(c.challengeId, c),
    forDay: (u, d) => {
      const id = byDay.get(`${u}|${d}`);
      return id ? byId.get(id) : undefined;
    },
    putDay: (u, d, id) => void byDay.set(`${u}|${d}`, id),
  };
}

export interface WakeDeps {
  plan: PlanDeps;
  store: WakeStore;
  readSettings: (userId: string) => Promise<Record<string, unknown>>;
  /**
   * Null: there is no photo challenge, the button takes its place. `refused`: ai says the consent
   * is missing, which is checked with `hasConsent` first.
   */
  generateChallenge: (
    userId: string,
    now: Date,
    acceptUntil?: Date,
  ) => Promise<GeneratedChallenge | "refused" | null>;
  /** Identity's `wake_photo` consent; throws when identity gives no clear answer. */
  hasConsent?: (userId: string) => Promise<boolean>;
  /** notify `sendPhotoRequest` through the shared channel adapter. */
  sendPhotoRequest: (userId: string, message: MessageRef, challengeId: string) => Promise<void>;
  /** False when `sendPhotoRequest` reaches nobody: a request nobody got makes no fault. */
  delivers?: boolean;
  /** When the service was not running; a window that overlaps one raises no fault. */
  outages?: OutageDeps["outages"];
  observeStall?: OutageDeps["observeStall"];
  onOutageWaiver?: OutageDeps["onOutageWaiver"];
  /**
   * notify sends the wake message: with the I-am-up button, or plain. A button must fail unless
   * the chat took it. Without this port only the photo challenge is sent.
   */
  sendWakeMessage?: (userId: string, message: WakeMessage) => Promise<void>;
  /** Holds the sent buttons and reminders. */
  routineStore?: RoutineStore;
  /** A plain chat reply. */
  sendReply: (userId: string, message: MessageRef) => Promise<void>;
  /** Wake level in force at `now` (pending lowering from `commit` included); default from settings. */
  levelOf?: (userId: string, raw: Record<string, unknown>, now: Date) => RoutineLevel;
}

const FAKE_KEYS = [
  "routine.wake_challenge.fingers",
  "routine.wake_challenge.sink",
  "routine.wake_challenge.object",
];
const FAKE_MAX_FINGERS = 5;

/** Fake generator for M1: the challenge changes by day; the real text comes from ai later. */
export const fakeChallengeGenerator = async (
  _userId: string,
  now: Date,
): Promise<GeneratedChallenge> => {
  const dayIndex = Math.floor(now.getTime() / (24 * 60 * MINUTE_MS));
  const key = FAKE_KEYS[dayIndex % FAKE_KEYS.length] as string;
  return {
    challengeId: randomUUID(),
    key,
    params:
      key === FAKE_KEYS[0]
        ? { n: 1 + (dayIndex % FAKE_MAX_FINGERS) }
        : ({} as Record<string, number>),
  };
};

interface WakeSettings {
  level: RoutineLevel;
  windowMinutes: number;
  zone: string;
}

/** Invalid or missing values fall back to the registry defaults. */
function wakeSettings(raw: Record<string, unknown>): WakeSettings {
  const level = RoutineLevelSchema.safeParse(raw["routine.wake.level"]);
  const levelValue = level.success ? level.data : SETTINGS["routine.wake.level"].default;
  const window = raw["routine.wake_photo_window_minutes"];
  const windowValue =
    typeof window === "number" && Number.isInteger(window) && window > 0
      ? window
      : (SETTINGS["routine.wake_photo_window_minutes"].default as number);
  return {
    level: levelValue as RoutineLevel,
    windowMinutes: windowValue,
    zone: zoneSetting(raw["calendar.time_zone"]),
  };
}

function levelInForce(
  deps: WakeDeps,
  userId: string,
  raw: Record<string, unknown>,
  now: Date,
): RoutineLevel {
  return deps.levelOf ? deps.levelOf(userId, raw, now) : wakeSettings(raw).level;
}

const pad = (n: number) => String(n).padStart(2, "0");

function envelope<T extends EventEnvelope["type"]>(
  deps: WakeDeps,
  id: string,
  type: T,
  userId: string,
  payload: unknown,
): EventEnvelope {
  return {
    id,
    type,
    occurredAt: deps.plan.now().toISOString(),
    userId,
    schemaVersion: 1,
    payload,
  } as EventEnvelope;
}

export interface WakeMessage {
  message: MessageRef;
  /** The user's local day (YYYY-MM-DD); the button answers for this day only. */
  day: string;
  button: boolean;
}

/**
 * The quick question beside a button that replaced the photo (spec 22 section 4.6). It records
 * nothing, so a failed send is dropped rather than sending the button again.
 */
async function askQuickQuestion(deps: WakeDeps, userId: string): Promise<void> {
  const message = { key: "routine.wake_quick_question", params: {} };
  await deps.sendReply(userId, message).catch(() => undefined);
}

/**
 * The text of a wake-up that asks for no photo: plain at `remind`, else with the button. True when
 * it went out.
 */
async function sendWakeText(
  deps: WakeDeps,
  userId: string,
  input: {
    button: boolean;
    day: string;
    wakeMs: number;
    graceMinutes: number;
    windowMinutes: number;
  },
  now: Date,
): Promise<boolean> {
  const { button, day, wakeMs, graceMinutes, windowMinutes } = input;
  const store = deps.routineStore;
  if (!store || !deps.sendWakeMessage) return false;
  const nowMs = now.getTime();
  const lastMinutes = button ? Math.max(graceMinutes, windowMinutes) : windowMinutes;
  if (nowMs > wakeMs + lastMinutes * MINUTE_MS) return false;
  const reminderId = `routine-wake-reminder-${userId}-${day}`;
  if (!button && store.hasReminded(userId, reminderId)) return false;
  const key = button ? "routine.wake_up" : "routine.wake_reminder";
  await deps.sendWakeMessage(userId, { message: { key, params: {} }, day, button });
  if (!button) {
    store.markReminded(userId, reminderId);
    return true;
  }
  store.putWakeAsk(userId, day, {
    wakeAt: new Date(wakeMs).toISOString(),
    graceMinutes,
    // Sent in a later minute than the wake time: our delay, not the user's.
    excused: nowMs - wakeMs >= MINUTE_MS,
  });
  return true;
}

/**
 * Sends today's wake-up: the photo challenge at `commit` with the photo method, the I-am-up
 * button at `track`, for another method or when ai gives no photo challenge, a plain message at
 * `remind`. It first judges the photo challenges of yesterday and today.
 *
 * The challenge goes out once the wake time is reached and the photo window is still open.
 * The event is announced only after the send succeeded, so a failure is retried by the next run.
 */
export async function runWakeForUser(deps: WakeDeps, userId: string, now: Date): Promise<void> {
  const raw = await deps.readSettings(userId);
  const s = wakeSettings(raw);
  const yesterday = zoneParts(now.getTime() - 24 * 60 * MINUTE_MS, s.zone);
  // Judged whatever the level is now: the level at each deadline decides.
  for (const d of [yesterday, zoneParts(now.getTime(), s.zone)]) {
    await judgeWakeChallenge(deps, userId, raw, `${d.y}-${pad(d.mo)}-${pad(d.d)}`, now);
  }
  // The level in force, so a pending lowering from `commit` still gets its photo this week.
  const level = levelInForce(deps, userId, raw, now);
  if (level === "off") return;
  const nowMs = now.getTime();
  const today = zoneParts(nowMs, s.zone);
  const day = `${today.y}-${pad(today.mo)}-${pad(today.d)}`;
  const [hour, minute] = wakeTimeOf(raw, day).split(":").map(Number) as [number, number];
  const wakeMs = zonedInstant(today.y, today.mo, today.d, hour, minute, s.zone);
  if (nowMs < wakeMs || deps.store.forDay(userId, day)) return;
  // A sent button stays the check-in of the day, whatever the method is changed to afterwards.
  if (deps.routineStore?.getWakeAsk(userId, day)) return;
  const commit = resolveCommitSettings(raw, "wake");
  const sendText = (button: boolean) => {
    const { graceMinutes } = commit;
    const input = { button, day, wakeMs, graceMinutes, windowMinutes: s.windowMinutes };
    return sendWakeText(deps, userId, input, now);
  };
  if (level !== "commit" || commit.method !== "photo_challenge") {
    await sendText(level !== "remind");
    return;
  }
  // Last moment to start the challenge; the photo window itself runs from the actual send.
  const windowEndMs = wakeMs + s.windowMinutes * MINUTE_MS;
  if (nowMs > windowEndMs) return;

  // A photo counts up to the later of the window end and wake time plus grace.
  const acceptUntilMs = Math.max(
    nowMs + s.windowMinutes * MINUTE_MS,
    wakeMs + commit.graceMinutes * MINUTE_MS,
  );
  // A photo within the grace counts, so ai keeps the challenge that long, plus a minute of
  // transport slack: the send time judged here is what decides.
  const openUntilMs = Math.max(acceptUntilMs, lateFromMs(wakeMs, commit.graceMinutes));
  const generated = await deps.generateChallenge(userId, now, new Date(openUntilMs + MINUTE_MS));
  // ai cannot tell an identity outage from a missing consent: only identity's own "no" counts.
  // Anything else throws, so the next run asks for the photo again. A refusal that lasts to the
  // end of the window is not left in silence: the button goes out.
  if (
    generated === "refused" &&
    (await deps.hasConsent?.(userId)) &&
    nowMs + LAST_RETRY_MARGIN_MS <= windowEndMs
  ) {
    throw new Error("ai refused a wake challenge although the consent is given");
  }
  // No vision model, or ai will not take a photo: the button takes the photo's place.
  if (!generated || generated === "refused") {
    if (await sendText(true)) await askQuickQuestion(deps, userId);
    return;
  }
  // Sent so late that a full window no longer ends inside the grace: our delay, not the user's.
  // A window longer than the grace never fits, so there only a send in a later minute excuses.
  const delayMinutes = Math.floor((nowMs - wakeMs) / MINUTE_MS);
  const excused = delayMinutes > Math.max(0, commit.graceMinutes - s.windowMinutes);
  await deps.sendPhotoRequest(
    userId,
    { key: generated.key, params: generated.params },
    generated.challengeId,
  );
  deps.store.put({
    challengeId: generated.challengeId,
    userId,
    wakeAt: new Date(wakeMs).toISOString(),
    sentAt: now.toISOString(),
    challengeKey: generated.key,
    challengeParams: generated.params,
    windowEndsAt: new Date(acceptUntilMs).toISOString(),
    state: "sent",
    receivedAt: null,
    grade: null,
    graceMinutes: commit.graceMinutes,
    ...(excused ? { excused } : {}),
  });
  deps.store.putDay(userId, day, generated.challengeId);
  await deps.plan.publish(
    envelope(
      deps,
      `routine-wake-challenge-sent-${generated.challengeId}`,
      "routine.wake_challenge_sent",
      userId,
      {
        challengeId: generated.challengeId,
        sentAt: now.toISOString(),
      },
    ),
  );
}

/**
 * `wake_late` for a committed photo wake-up: the grace passed with no accepted photo (spec 22
 * sections 1 and 3). Nothing is blamed for a request we sent late or could not deliver, or for a
 * photo our side could not check. A photo sent in time waits for its grade.
 */
async function judgeWakeChallenge(
  deps: WakeDeps,
  userId: string,
  raw: Record<string, unknown>,
  day: string,
  now: Date,
): Promise<void> {
  const c = deps.store.forDay(userId, day);
  // After the fallback the button is judged instead (`runMissedCheckinsForUser`).
  if (!c || c.judged || c.buttonFallback || deps.delivers === false) return;
  const wakeMs = Date.parse(c.wakeAt);
  const commit = resolveCommitSettings(raw, "wake", wakeMs);
  const graceMinutes = c.graceMinutes ?? commit.graceMinutes;
  const deadlineMs = wakeMs + graceMinutes * MINUTE_MS;
  if (!isDueForVerdict(wakeMs, now.getTime(), graceMinutes)) return;
  const inTime = c.receivedAt !== null && isWithinGrace(c.wakeAt, c.receivedAt, graceMinutes);
  if (inTime && c.state === "received") return;
  const passedInTime = inTime && c.grade === "pass";
  const ourFailure =
    c.excused === true ||
    c.unclearExcused === true ||
    (c.unchecked === true && c.state !== "graded");
  if (
    !passedInTime &&
    !ourFailure &&
    levelInForce(deps, userId, raw, new Date(deadlineMs)) === "commit" &&
    !committedAfter(raw, "wake", deadlineMs)
  ) {
    // Not marked as judged: the waiver is decided again from the recorded outages.
    if (waivedByOutage(deps, userId, "wake", day, wakeMs, deadlineMs)) return;
    // `occurredAt - minutesLate` is the wake time: rules counts one wake-up once by it.
    const minutesLate = graceMinutes + 1;
    const occurredAt = new Date(wakeMs + minutesLate * MINUTE_MS).toISOString();
    await deps.plan.publish(
      envelope(deps, `routine-late-wake-photo-${userId}-${day}`, "routine.late_detected", userId, {
        routine: "wake",
        faultType: commit.faultType,
        occurredAt,
        minutesLate,
        weight: commit.weight,
        checkinWindow: { from: c.wakeAt, to: new Date(deadlineMs).toISOString() },
      }),
    );
    c.lateFault = { occurredAt, minutesLate };
  }
  c.judged = true;
  deps.store.put(c);
}

export async function runWakeJob(
  deps: WakeDeps,
  now: Date,
): Promise<{ checked: number; failed: string[] }> {
  const users = [...new Set(deps.plan.store.allWeeks().map((w) => w.userId))];
  const failed: string[] = [];
  for (const userId of users) {
    try {
      await runWakeForUser(deps, userId, now);
    } catch {
      failed.push(userId);
    }
  }
  return { checked: users.length, failed };
}

export type PhotoResult =
  | { ok: true; accepted: boolean; challengeKey: string }
  | { ok: false; error: "not_found" | "already_graded" };

/** A photo still within the grace is taken even when the window closed at the nominal minute. */
const isInWindow = (c: WakeChallenge, sentMs: number): boolean =>
  sentMs >= Date.parse(c.sentAt) &&
  (sentMs <= Date.parse(c.windowEndsAt) ||
    (c.graceMinutes !== undefined && !isPastGrace(Date.parse(c.wakeAt), sentMs, c.graceMinutes)));

/**
 * A photo arrived in chat at `sentAt` (the channel's send time, the hard fact). Inside the window
 * it is announced and notify goes on to hand it to ai; after the window it is answered in plain
 * words and never graded as the wake proof.
 */
export async function receiveWakePhoto(
  deps: WakeDeps,
  userId: string,
  challengeId: string,
  sentAt: Date,
): Promise<PhotoResult> {
  const c = deps.store.get(challengeId);
  if (!c || c.userId !== userId) return { ok: false, error: "not_found" };
  if (c.state === "graded") return { ok: false, error: "already_graded" };
  if (c.state === "received") {
    // The first photo is being checked; it stays the proof and its send time is kept.
    await deps.sendReply(userId, { key: "routine.wake_photo_pending", params: {} });
    return { ok: true, accepted: false, challengeKey: c.challengeKey };
  }
  if (c.closed) {
    await deps.sendReply(userId, limitReply(c));
    return { ok: true, accepted: false, challengeKey: c.challengeKey };
  }
  const sentMs = sentAt.getTime();
  if (!isInWindow(c, sentMs)) {
    await deps.sendReply(userId, { key: "routine.wake_photo_late", params: {} });
    return { ok: true, accepted: false, challengeKey: c.challengeKey };
  }
  c.state = "received";
  c.receivedAt = sentAt.toISOString();
  c.acceptedAt = deps.plan.now().toISOString();
  delete c.refused;
  deps.store.put(c);
  await deps.plan.publish(
    envelope(
      deps,
      `routine-wake-photo-received-${challengeId}-${sentMs}`,
      "routine.wake_photo_received",
      userId,
      {
        challengeId,
        receivedAt: c.receivedAt,
      },
    ),
  );
  return { ok: true, accepted: true, challengeKey: c.challengeKey };
}

/** True when the button may still give the user another way to check in at the retry limit. */
function canOfferButton(deps: WakeDeps, c: WakeChallenge, graceMinutes: number): boolean {
  if (!deps.routineStore || !deps.sendWakeMessage) return false;
  // A morning that is neutral already needs no other way.
  if (c.excused || c.unchecked || c.buttonFallback) return false;
  return Date.parse(c.wakeAt) + graceMinutes * MINUTE_MS - deps.plan.now().getTime() >= MINUTE_MS;
}

/**
 * Sends the I-am-up button in place of the photo. From then on the button is judged, with the
 * grace of the challenge. The caller has already stored the morning as excused, so that no fault
 * can come without a button: the excuse is lifted only once the chat took it.
 */
async function offerButton(deps: WakeDeps, c: WakeChallenge, graceMinutes: number): Promise<void> {
  try {
    const raw = await deps.readSettings(c.userId);
    const p = zoneParts(Date.parse(c.wakeAt), zoneSetting(raw["calendar.time_zone"]));
    const day = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
    const message = { key: "routine.wake_up", params: {} };
    await deps.sendWakeMessage!(c.userId, { message, day, button: true });
    deps.routineStore!.putWakeAsk(c.userId, day, {
      wakeAt: c.wakeAt,
      graceMinutes,
      excused: false,
    });
    c.buttonFallback = true;
    delete c.unclearExcused;
    deps.store.put(c);
  } catch {
    // The excuse the caller stored stands.
    return;
  }
  await askQuickQuestion(deps, c.userId);
}

/**
 * The local day of the button sent for this challenge. Found by its wake time, which needs no
 * settings: the local date is the UTC date of the wake time or one next to it.
 */
function buttonDayOf(store: RoutineStore, c: WakeChallenge): string | undefined {
  return [0, 1, -1]
    .map((offset) => new Date(Date.parse(c.wakeAt) + offset * 24 * 60 * MINUTE_MS))
    .map((date) => date.toISOString().slice(0, 10))
    .find((day) => store.getWakeAsk(c.userId, day)?.wakeAt === c.wakeAt);
}

/**
 * A failure of ours found after the fallback also excuses the button. A lost photo that was in
 * time takes back the fault the button already raised.
 */
async function excuseButton(deps: WakeDeps, c: WakeChallenge): Promise<void> {
  const store = deps.routineStore;
  if (!store || !c.buttonFallback || !(c.excused || c.unchecked)) return;
  const day = buttonDayOf(store, c);
  if (!day) return;
  const ask = store.getWakeAsk(c.userId, day)!;
  store.putWakeAsk(c.userId, day, { ...ask, excused: true });
  // `excused` on the challenge means the lost photo was inside the grace.
  if (!c.excused || !ask.lateFault) return;
  await publishWithdrawal(deps, c, ask.lateFault);
  // Kept until the bus took it, so a repeated report retries.
  const { lateFault: _taken, ...rest } = store.getWakeAsk(c.userId, day)!;
  store.putWakeAsk(c.userId, day, rest);
}

/**
 * An unclear grade is never the reason for a fault, the missing accepted check-in is. It excuses a
 * photo sent in time only when the answer left less than a minute to retake, or when ai takes no
 * other photo for this challenge and no button can replace it. The last one closes the challenge.
 * Returns what to change and changes nothing, so a redelivery after a failure counts the photo
 * once.
 */
async function judgeUnclear(deps: WakeDeps, c: WakeChallenge, receivedAt: string) {
  const unclearCount = (c.unclearCount ?? 0) + 1;
  const raw = await deps.readSettings(c.userId);
  const grace = c.graceMinutes ?? resolveCommitSettings(raw, "wake").graceMinutes;
  const max = SETTINGS["routine.wake_nudge_max"].schema.safeParse(raw["routine.wake_nudge_max"]);
  const cap = max.success ? max.data : SETTINGS["routine.wake_nudge_max"].default;
  const closed = unclearCount >= (cap as number);
  const leftMs = Date.parse(c.wakeAt) + grace * MINUTE_MS - deps.plan.now().getTime();
  const inTime = isWithinGrace(c.wakeAt, receivedAt, grace);
  const button = closed && inTime && canOfferButton(deps, c, grace);
  const excused = inTime && !button && !c.buttonFallback && (closed || leftMs < MINUTE_MS);
  const change: Partial<WakeChallenge> = {
    unclearCount,
    ...(closed
      ? { closed: "unclear_limit" as const, closedPhotoAt: c.closedPhotoAt ?? receivedAt }
      : {}),
    ...(excused ? { unclearExcused: true } : {}),
  };
  return { change, button, grace };
}

/** The answer on a closed challenge: it never asks for another photo. */
function limitReply(c: WakeChallenge): MessageRef {
  const key = isWakeNeutral(c) ? "routine.wake_photo_limit_excused" : "routine.wake_photo_limit";
  return { key, params: {} };
}

function publishWithdrawal(
  deps: WakeDeps,
  c: WakeChallenge,
  report: { occurredAt: string; minutesLate: number },
): void | Promise<void> {
  return deps.plan.publish(
    envelope(deps, `routine-late-withdrawn-${c.challengeId}`, "routine.late_withdrawn", c.userId, {
      routine: "wake",
      faultType: "wake_late",
      ...report,
    }),
  );
}

/** Takes the `wake_late` report back; kept until the bus took it, so a later report retries. */
async function withdrawLateFault(deps: WakeDeps, c: WakeChallenge): Promise<void> {
  if (!c.lateFault) return;
  await publishWithdrawal(deps, c, c.lateFault);
  delete c.lateFault;
  deps.store.put(c);
}

async function graceOf(deps: WakeDeps, userId: string): Promise<number> {
  return resolveCommitSettings(await deps.readSettings(userId), "wake").graceMinutes;
}

/** False for a photo sent after the one that closed the challenge (#1681). */
function couldBeChecked(c: WakeChallenge, sentAt: string): boolean {
  return c.closedPhotoAt === undefined || Date.parse(sentAt) <= Date.parse(c.closedPhotoAt);
}

/**
 * notify could not hand a photo over: the challenge waits for another one. A photo that was inside
 * the grace keeps the morning excused, whenever the next one arrives. `sentAt` names a photo that
 * was never recorded here, because telling us failed. A fault raised before that report is taken
 * back when the photo was in time. Losing a photo that a closed challenge would never have checked
 * costs the user nothing, so it excuses nothing.
 */
export async function releaseWakePhoto(
  deps: WakeDeps,
  userId: string,
  challengeId: string,
  sentAt?: Date,
): Promise<{ ok: true; released: boolean } | { ok: false; error: "not_found" }> {
  const c = deps.store.get(challengeId);
  if (!c || c.userId !== userId) return { ok: false, error: "not_found" };
  const held = c.state === "received";
  let lostAt = held ? c.receivedAt : null;
  const reported = sentAt && isInWindow(c, sentAt.getTime()) ? sentAt.toISOString() : null;
  if (c.state === "sent" && reported) lostAt = reported;
  const grace = c.graceMinutes ?? (await graceOf(deps, userId));
  const excusedBefore = c.excused === true;
  const proof = reported ?? lostAt;
  // Once a grade stands, no report of a lost photo takes back what it led to.
  const counts = proof !== null && couldBeChecked(c, proof);
  if (c.lateFault && counts && c.state !== "graded" && isWithinGrace(c.wakeAt, proof, grace)) {
    c.excused = true;
    deps.store.put(c);
    await withdrawLateFault(deps, c);
  }
  if (!lostAt) return { ok: true, released: false };
  if (!couldBeChecked(c, lostAt)) {
    if (held) {
      c.state = "sent";
      c.receivedAt = null;
      deps.store.put(c);
    }
    await deps.sendReply(userId, limitReply(c));
    // The user is answered: with `false` notify would ask for a resend as well.
    return { ok: true, released: true };
  }
  const inGrace = isWithinGrace(c.wakeAt, lostAt, grace);
  if (inGrace) c.excused = true;
  const gaveExcuse = !excusedBefore && c.excused === true;
  // With no photo held, a known send time is the same release reported again.
  if (held || !c.lostPhotos?.some((p) => p.sentAt === lostAt))
    c.lostPhotos = [...(c.lostPhotos ?? []), { sentAt: lostAt, gaveExcuse, inGrace }];
  c.unchecked = true;
  c.state = "sent";
  c.receivedAt = null;
  deps.store.put(c);
  await excuseButton(deps, c);
  const retry = { key: "routine.wake_photo_retry", params: {} };
  await deps.sendReply(userId, c.closed ? limitReply(c) : retry);
  return { ok: true, released: true };
}

export type WakeRefusal = "consent_required" | "key_unusable" | "limit_reached";

/**
 * The photo held from `sentAt` is too large to grade. It is dropped and nothing is excused, so the
 * deadline runs as if it never came (Q-0045). A report that names another photo changes nothing.
 */
export function dropOversizeWakePhoto(
  deps: WakeDeps,
  userId: string,
  challengeId: string,
  sentAt: Date,
): { ok: true; recorded: boolean } | { ok: false; error: "not_found" } {
  const c = deps.store.get(challengeId);
  if (!c || c.userId !== userId) return { ok: false, error: "not_found" };
  if (c.state !== "received" || Date.parse(c.receivedAt as string) !== sentAt.getTime()) {
    return { ok: true, recorded: false };
  }
  c.state = "sent";
  c.receivedAt = null;
  deps.store.put(c);
  return { ok: true, recorded: true };
}

/**
 * ai will not check the photo; notify tells why. A refused consent or an unusable key is the
 * user's to fix: nothing is excused and the challenge waits. The retry limit of ai closes the
 * challenge; for a photo sent in time the button takes over, and where it cannot the morning is
 * excused (MW-626 (1)), taking back a fault raised before we heard of that photo.
 */
export async function refuseWakePhoto(
  deps: WakeDeps,
  userId: string,
  challengeId: string,
  reason: WakeRefusal,
): Promise<{ ok: true; recorded: boolean } | { ok: false; error: "not_found" }> {
  const c = deps.store.get(challengeId);
  if (!c || c.userId !== userId) return { ok: false, error: "not_found" };
  if (c.state === "graded") return { ok: true, recorded: false };
  let button: number | undefined;
  if (reason !== "limit_reached") c.refused = reason;
  else {
    if (c.receivedAt && !c.buttonFallback) {
      const grace = c.graceMinutes ?? (await graceOf(deps, userId));
      if (isWithinGrace(c.wakeAt, c.receivedAt, grace)) {
        if (canOfferButton(deps, c, grace)) button = grace;
        else {
          c.unclearExcused = true;
          // Before the photo is dropped, so a report repeated after a failure retries it.
          await withdrawLateFault(deps, c);
        }
      }
    }
    c.closed = "unclear_limit";
    c.closedPhotoAt ??= c.receivedAt ?? deps.plan.now().toISOString();
  }
  c.state = "sent";
  c.receivedAt = null;
  if (button !== undefined) c.unclearExcused = true;
  deps.store.put(c);
  if (button !== undefined) await offerButton(deps, c, button);
  return { ok: true, recorded: true };
}

/**
 * The released photo a grade belongs to: the latest one sent before `ai` made the grade. A grade
 * made after we accepted the photo now held belongs to that one: `ai` gets a photo only after that,
 * while a resend may be sent before the first one is graded.
 */
function lostPhotoOf(c: WakeChallenge, gradedAt?: string): LostPhoto | undefined {
  const madeMs = gradedAt ? Date.parse(gradedAt) : Infinity;
  const heldSince = Date.parse((c.acceptedAt ?? c.receivedAt) as string);
  if (c.state === "received" && (!gradedAt || madeMs >= heldSince)) return;
  return c.lostPhotos?.filter((p) => Date.parse(p.sentAt) <= madeMs).at(-1);
}

/**
 * The released photo failed after all, so losing it excuses nothing and the morning is judged
 * again. Another lost photo sent in time takes over the excuse.
 */
function revokeExcuse(c: WakeChallenge, failed: LostPhoto): void {
  if (failed.gaveExcuse) {
    const other = c.lostPhotos?.find((p) => p !== failed && p.inGrace);
    if (other) other.gaveExcuse = true;
    else delete c.excused;
  }
  // A fault already reported stands; only a morning passed over without one is looked at again.
  if (!c.excused && !c.lateFault) delete c.judged;
}

/**
 * `ai.photo_graded`: ai already deleted the image. A pass makes the send time of the graded photo
 * the wake time; `unclear` asks for another photo and records no wake time; a repeated delivery is
 * ignored once the grade is applied. The grade of a released photo still counts (#1650).
 */
export async function applyPhotoGrade(
  deps: WakeDeps,
  challengeId: string,
  grade: PhotoGrade,
  gradedAt?: string,
): Promise<"applied" | "ignored"> {
  const c = deps.store.get(challengeId);
  if (!c || c.state === "graded") return "ignored";
  const lost = lostPhotoOf(c, gradedAt);
  const photoAt = lost?.sentAt ?? (c.state === "received" ? c.receivedAt : null);
  if (!photoAt) return "ignored";
  /** A resend is being checked while an earlier photo gets its grade. */
  const holdsResend = lost !== undefined && c.state === "received";
  const userId = c.userId;
  let wakeTime: string | null = null;
  let minutesLate: number | null = null;
  const unclear = grade === "unclear" ? await judgeUnclear(deps, c, photoAt) : undefined;
  // Reported after the fault went out. Taken back first, so a redelivered grade retries it.
  if (c.lateFault && (grade === "pass" || unclear?.change.unclearExcused)) {
    const grace = c.graceMinutes ?? (await graceOf(deps, userId));
    if (isWithinGrace(c.wakeAt, photoAt, grace)) await withdrawLateFault(deps, c);
  }
  if (unclear) {
    Object.assign(c, unclear.change);
    if (lost) c.lostPhotos = c.lostPhotos?.filter((p) => p !== lost);
    else {
      c.state = "sent";
      c.receivedAt = null;
    }
  } else {
    if (lost) {
      if (grade === "fail") revokeExcuse(c, lost);
      delete c.lostPhotos;
      delete c.unchecked;
      c.receivedAt = photoAt;
    }
    c.state = "graded";
    c.grade = grade;
    if (grade === "pass") {
      wakeTime = photoAt;
      minutesLate = lateMinutesOf(c, wakeTime);
    }
  }
  if (unclear?.button) c.unclearExcused = true;
  deps.store.put(c);
  // Before anything that can fail: a redelivered grade is not looked at again.
  if (unclear?.button) await offerButton(deps, c, unclear.grace);
  await deps.plan.publish(
    envelope(
      deps,
      `routine-wake-graded-${challengeId}-${grade}-${c.state}-${wakeTime ?? "none"}`,
      "routine.wake_graded",
      userId,
      {
        challengeId,
        grade,
        wakeTime,
        minutesLate,
      },
    ),
  );
  // The resend answers for itself.
  if (unclear && holdsResend) return "applied";
  const raw = await deps.readSettings(userId);
  if (grade === "pass" && wakeTime !== null && minutesLate !== null) {
    await recordLateness(deps, userId, raw, c, wakeTime, minutesLate);
  }
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const reply: MessageRef =
    grade === "unclear"
      ? c.closed
        ? limitReply(c)
        : { key: "routine.wake_photo_unclear", params: {} }
      : grade === "fail"
        ? { key: "routine.wake_photo_failed", params: {} }
        : minutesLate === 0
          ? { key: "routine.wake_recorded", params: { time: localTime(wakeTime as string, zone) } }
          : {
              key: "routine.wake_recorded_late",
              params: { time: localTime(wakeTime as string, zone), minutes: minutesLate as number },
            };
  await deps.sendReply(userId, reply);
  return "applied";
}

/** Check-in for the review at `track`/`commit`; a fault only past the grace, at `commit`. */
async function recordLateness(
  deps: WakeDeps,
  userId: string,
  raw: Record<string, unknown>,
  challenge: WakeChallenge,
  wakeTime: string,
  minutesLate: number,
): Promise<void> {
  const level = levelInForce(deps, userId, raw, deps.plan.now());
  const commit = resolveCommitSettings(raw, "wake", Date.parse(challenge.wakeAt));
  const graceMinutes = challenge.graceMinutes ?? commit.graceMinutes;
  const result = evaluateLateness({
    level,
    graceMinutes,
    minutesLate,
  });
  if (result.recordCheckin) {
    await deps.plan.publish(
      envelope(
        deps,
        `routine-checkin-wake-${wakeTime}-${userId}`,
        "routine.checkin_recorded",
        userId,
        {
          kind: "wake",
          at: wakeTime,
          minutesLate,
        },
      ),
    );
  }
  const deadlineMs = Date.parse(challenge.wakeAt) + graceMinutes * MINUTE_MS;
  const excused = challenge.judged || challenge.unclearExcused;
  const wakeMs = Date.parse(challenge.wakeAt);
  const p = zoneParts(wakeMs, zoneSetting(raw["calendar.time_zone"]));
  const day = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
  if (
    result.fault &&
    !excused &&
    !committedAfter(raw, "wake", deadlineMs) &&
    !waivedByOutage(deps, userId, "wake", day, wakeMs, deadlineMs)
  ) {
    await deps.plan.publish(
      envelope(deps, `routine-late-wake-${wakeTime}-${userId}`, "routine.late_detected", userId, {
        routine: "wake",
        faultType: "wake_late",
        occurredAt: wakeTime,
        minutesLate,
        weight: commit.weight,
      }),
    );
    // Only after the publish, so the wake job retries a failed one.
    challenge.judged = true;
    challenge.lateFault = { occurredAt: wakeTime, minutesLate };
    deps.store.put(challenge);
  }
}

function localTime(iso: string, zone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

/** True while the whole minutes from wake time to `receivedAt` do not exceed the grace. */
export function isWithinGrace(wakeAt: string, receivedAt: string, graceMinutes: number): boolean {
  return !isPastGrace(Date.parse(wakeAt), Date.parse(receivedAt), graceMinutes);
}

export interface WakeView {
  challengeId: string;
  state: WakeChallengeState;
  grade: PhotoGrade | null;
  wakeAt: string;
  /** Set only for a passing photo: the send time of the accepted photo. */
  wakeTime: string | null;
  minutesLate: number | null;
  /** The challenge prompt: message key and params, rendered by the web in the user's locale. */
  messageKey: string;
  params: Record<string, string | number>;
  expiresAt: string;
  /** Decided here from the wake time and the grace; null until a photo passes. */
  onTime: boolean | null;
}

/** Today's wake challenge of the user (local day), for the web card; null before one was sent. */
export async function viewWakeToday(
  deps: WakeDeps,
  userId: string,
  now: Date,
): Promise<WakeView | null> {
  const s = wakeSettings(await deps.readSettings(userId));
  const t = zoneParts(now.getTime(), s.zone);
  const c = photoChallengeOf(deps.store, userId, `${t.y}-${pad(t.mo)}-${pad(t.d)}`);
  if (!c) return null;
  const passed = c.state === "graded" && c.grade === "pass" && c.receivedAt;
  const minutesLate = passed ? lateMinutesOf(c, c.receivedAt as string) : null;
  const grace = c.graceMinutes ?? (await graceOf(deps, userId));
  return {
    challengeId: c.challengeId,
    state: c.state,
    grade: c.grade,
    wakeAt: c.wakeAt,
    wakeTime: passed ? c.receivedAt : null,
    minutesLate,
    messageKey: c.challengeKey,
    params: c.challengeParams ?? {},
    expiresAt: c.windowEndsAt,
    onTime: passed
      ? c.excused === true || isWithinGrace(c.wakeAt, c.receivedAt as string, grace)
      : null,
  };
}
