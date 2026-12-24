import { CONSENT_TEXT_VERSIONS } from "@my-wife/identity";
import { sleepNightKey, type ScheduleDeps, type WakeStore } from "@my-wife/schedule";
import { demoWeekFirstDay } from "./demo-faults";
import { send } from "./demo-setup";

/**
 * The Routines artboard (B-99). The levels are user settings the demo gives the canvas values;
 * the week strip is not drawn here but decided by the schedule service from the facts below.
 */
export const DEMO_ROUTINE_SETTINGS = {
  "routine.wake.level": "commit",
  "routine.sleep.level": "track",
  "routine.meals.level": "remind",
} as const;

type SleepStore = NonNullable<ScheduleDeps["sleepStore"]>;
type SleepNight = Parameters<SleepStore["put"]>[0];

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** The demo user keeps the default zone, Asia/Ho_Chi_Minh, which has no daylight saving. */
const ZONE_OFFSET_MS = 7 * 60 * MINUTE_MS;
/** Weekday indexes (Monday is 0) the artboard draws late. */
const WAKE_LATE_DAY = 3;
const BEDTIME_MISSED_DAY = 2;
/** Minutes after the wake-up time that the photo of a late day arrived; today's arrived at 1. */
const LATE_PHOTO_MINUTES = 20;
const TODAY_PHOTO_MINUTES = 1;
/** The wake challenge of the artboard: "take a photo holding up 3 fingers". */
const CHALLENGE_FINGERS = 3;
const BEDTIME = "23:00";
const BEDTIME_MISSED_MINUTES = 40;

/** Local `YYYY-MM-DD` plus `HH:MM` as a UTC instant. */
function instantOf(date: string, hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return Date.parse(`${date}T00:00:00Z`) + (h * 60 + m) * MINUTE_MS - ZONE_OFFSET_MS;
}

/** In-memory `sleep_night` store the demo seeds and hands to the schedule service. */
export function createDemoSleepStore(): SleepStore {
  const nights = new Map<string, SleepNight>();
  const key = (u: string, d: string) => `${u}|${d}`;
  return {
    get: (u, d) => nights.get(key(u, d)),
    put: (n) => void nights.set(key(n.userId, sleepNightKey(n)), n),
  };
}

/**
 * The recorded facts behind the week strips: the wake photo of each day and the nights of the
 * running week. Thursday's photo arrived past the 15 minutes of grace and Wednesday's night went
 * past bedtime; today's challenge is the artboard's, passed at 06:31. Time is a parameter.
 */
export function seedDemoRoutineFacts(deps: {
  wake: WakeStore;
  sleep: SleepStore;
  userId: string;
  now: Date;
}): void {
  const { wake, sleep, userId } = deps;
  const monday = demoWeekFirstDay(deps.now, 0);
  const today = new Date(deps.now.getTime() + ZONE_OFFSET_MS).toISOString().slice(0, 10);
  const dayOf = (i: number) =>
    new Date(Date.parse(`${monday}T00:00:00Z`) + i * DAY_MS).toISOString().slice(0, 10);
  const iso = (ms: number) => new Date(ms).toISOString();

  for (let i = 0; i < 7; i++) {
    const date = dayOf(i);
    if (date > today) break;
    const challenge = wake.forDay(userId, date);
    if (challenge && (i === WAKE_LATE_DAY || date === today)) {
      const minutes = date === today ? TODAY_PHOTO_MINUTES : LATE_PHOTO_MINUTES;
      wake.put({
        ...challenge,
        ...(date === today ? { challengeParams: { n: CHALLENGE_FINGERS } } : {}),
        receivedAt: iso(Date.parse(challenge.wakeAt) + minutes * MINUTE_MS),
      });
    }
    // The night that starts on this day; the one of today is not over yet.
    if (date === today) continue;
    const bedtimeMs = instantOf(date, BEDTIME);
    const night: SleepNight = {
      userId,
      nightDate: date,
      state: "sleeping",
      bedtimeAt: iso(bedtimeMs),
      remindedAt: iso(bedtimeMs - 30 * MINUTE_MS),
    };
    if (i === BEDTIME_MISSED_DAY) {
      night.lateNightLabelledAt = iso(bedtimeMs + BEDTIME_MISSED_MINUTES * MINUTE_MS);
      night.bedtimeMissedAt = night.lateNightLabelledAt;
    }
    sleep.put(night);
  }
}

type Text = Record<"vi" | "en", string>;
/** The name of the user's own routine is stored content of the user, not interface text. */
const EXERCISE: Text = { vi: "Tập thể dục", en: "Exercise" };
const EXERCISE_TIME = "17:30";
const EXERCISE_LEAD_MINUTES = 10;
const WAKE_FAULT_WEIGHT = 1;
/** Every card but wake-up shows no grace on the artboard. */
const NO_GRACE = { commit: { graceMinutes: 0 } };
const MEAL_TIMES = { lunch: "12:00", dinner: "19:00" } as const;

/**
 * Gives the routine cards their artboard values through the schedule routes: the starter routines
 * are seeded on the first read and breakfast, which the artboard does not draw, is deleted. Then
 * lunch and dinner times, the wake fault weight, no grace for the other cards and the user's
 * Exercise routine (created at remind, then lowered to off) are set. The demo user's `wake_photo`
 * consent comes first: without it wake-up is not seeded at `commit`. Idempotent.
 */
export async function seedDemoRoutineCards(deps: {
  scheduleUrl: string;
  identityUrl: string;
  userId: string;
  locale: "vi" | "en";
}): Promise<void> {
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${deps.scheduleUrl}${path}`, {
      method,
      // A JSON content type with no body (DELETE) is refused by the server.
      headers: {
        "x-user-id": deps.userId,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`demo seed: ${method} ${path} ${res.status}`);
    return ((await res.json()) as { data: T }).data;
  };
  await send(
    `${deps.identityUrl}/consents`,
    { "x-user-id": deps.userId },
    { kind: "wake_photo", textVersion: CONSENT_TEXT_VERSIONS.wake_photo ?? 1 },
  );
  type Card = { id: string; name: string | null; kind: string; time: string; leadMinutes: number };
  const list = () => call<{ routines: Card[] }>("GET", "/routines").then((d) => d.routines);
  const cards = await list();
  if (cards.some((c) => c.id === "breakfast")) await call("DELETE", "/routines/breakfast");
  for (const [id, time] of Object.entries(MEAL_TIMES)) {
    if (cards.find((c) => c.id === id)?.time !== time)
      await call("PUT", `/routines/${id}`, { time });
  }
  await call("PUT", "/routines/wake", { commit: { faultWeight: WAKE_FAULT_WEIGHT } });
  for (const id of ["sleep", ...Object.keys(MEAL_TIMES)]) {
    await call("PUT", `/routines/${id}`, NO_GRACE);
  }
  if (!cards.some((c) => c.kind === "custom")) {
    const created = await call<{ routine: Card }>("POST", "/routines", {
      name: EXERCISE[deps.locale],
      time: EXERCISE_TIME,
      level: "remind",
    });
    const id = created.routine.id;
    await call("PUT", `/routines/${id}`, { leadMinutes: EXERCISE_LEAD_MINUTES, ...NO_GRACE });
    await call("POST", "/routines/level-changes", { routineId: id, from: "remind", to: "off" });
  }
}
