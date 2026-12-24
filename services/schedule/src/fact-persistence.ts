/**
 * Durable check-ins, sent reminders, wake challenges, sleep nights, habit days and first sights,
 * over a per-user cache so the stores stay synchronous. Every change is written as soon as it
 * happens (changes of one synchronous step in one transaction). A failed write stays queued for
 * the next one: a fact that happened is never forgotten by this process.
 */
import { failure } from "./routine-persistence";
import { MISSED_ID_PREFIX, type AskedCheckin, type RoutineStore, type WakeAsk } from "./routines";
import type { HabitStore } from "./routine-tapering";
import { sleepNightKey, type SleepNight, type SleepStore } from "./sleep";
import type { WakeChallenge, WakeStore } from "./wake";

export type FactKind =
  | "checkin"
  | "asked"
  | "reminder"
  | "wake_ask"
  | "wake_challenge"
  | "wake_day"
  | "sleep_night"
  | "habit_day"
  | "habit_proposal"
  | "first_seen";

export interface Fact {
  kind: FactKind;
  key: string;
  data: unknown;
}

/** Durable rows of the facts, one user at a time. */
export interface FactBackend {
  load(userId: string): Promise<Fact[]>;
  /** Inserts or replaces the facts, all or none. */
  save(userId: string, facts: readonly Fact[]): Promise<void>;
}

export interface FactPersistence {
  /** Must resolve before the stores are used for this user. */
  load(userId: string): Promise<void>;
  /** Resolves when every change of the user is durable. */
  flush(userId: string): Promise<void>;
  /** Flushes every user; returns those whose changes are still not saved. */
  flushAll(): Promise<string[]>;
}

export type RoutineFacts = Pick<
  RoutineStore,
  | "hasReminded"
  | "markReminded"
  | "getCheckin"
  | "putCheckin"
  | "getAsked"
  | "putAsked"
  | "getWakeAsk"
  | "putWakeAsk"
  | "getFirstSeen"
  | "putFirstSeen"
  | "earliestJudgedDay"
>;

interface Cached {
  data: unknown;
  /** As last written, to skip a write that changes nothing. */
  json: string;
}

interface UserFacts {
  loaded: Promise<void>;
  facts: Map<string, Cached>;
  dirty: Map<string, Fact>;
  /** Settles when the last save is over. */
  saving: Promise<void>;
}

const idOf = (kind: FactKind, key: string) => `${kind}|${key}`;

export function createPersistentFactStores(backend: FactBackend): {
  factPersistence: FactPersistence;
  routineFacts: RoutineFacts;
  wakeStore: WakeStore;
  sleepStore: SleepStore;
  habitStore: HabitStore;
} {
  const users = new Map<string, UserFacts>();
  /** A challenge is looked up by its id alone. */
  const challengeOwners = new Map<string, string>();

  const factsOf = (userId: string): UserFacts => {
    const user = users.get(userId);
    if (!user) throw new Error("schedule.facts_not_loaded");
    return user;
  };
  const read = <T>(userId: string, kind: FactKind, key: string): T | undefined =>
    factsOf(userId).facts.get(idOf(kind, key))?.data as T | undefined;

  const save = (userId: string): Promise<void> => {
    const user = users.get(userId);
    if (!user) return Promise.resolve();
    const next = user.saving
      .catch(() => undefined)
      .then(async () => {
        if (user.dirty.size === 0) return;
        const batch = [...user.dirty];
        user.dirty.clear();
        try {
          await backend.save(
            userId,
            batch.map(([, fact]) => fact),
          );
        } catch (err) {
          // Queued again, unless a newer value is already waiting.
          for (const [id, fact] of batch) if (!user.dirty.has(id)) user.dirty.set(id, fact);
          throw failure("schedule.routines_save_failed", err);
        }
      });
    user.saving = next;
    return next;
  };

  const write = (userId: string, kind: FactKind, key: string, data: unknown): void => {
    const user = factsOf(userId);
    const id = idOf(kind, key);
    const json = JSON.stringify(data);
    const known = user.facts.get(id);
    user.facts.set(id, { data, json });
    if (known?.json === json) return;
    const startsBatch = user.dirty.size === 0;
    user.dirty.set(id, { kind, key, data: structuredClone(data) });
    // A failure is reported by the flush that follows, which tries again.
    if (startsBatch) queueMicrotask(() => void save(userId).catch(() => undefined));
  };

  const factPersistence: FactPersistence = {
    async load(userId) {
      let user = users.get(userId);
      if (!user) {
        const fresh: UserFacts = {
          loaded: Promise.resolve(),
          facts: new Map(),
          dirty: new Map(),
          saving: Promise.resolve(),
        };
        fresh.loaded = backend.load(userId).then(
          (rows) => {
            for (const { kind, key, data } of rows) {
              fresh.facts.set(idOf(kind, key), { data, json: JSON.stringify(data) });
              if (kind === "wake_challenge") challengeOwners.set(key, userId);
            }
          },
          (err: unknown) => {
            users.delete(userId);
            throw failure("schedule.routines_load_failed", err);
          },
        );
        users.set(userId, (user = fresh));
      }
      await user.loaded;
    },
    flush: save,
    async flushAll() {
      const failed: string[] = [];
      for (const userId of users.keys()) await save(userId).catch(() => failed.push(userId));
      return failed;
    },
  };

  const routineFacts: RoutineFacts = {
    hasReminded: (userId, id) => read(userId, "reminder", id) !== undefined,
    markReminded: (userId, id) => write(userId, "reminder", id, {}),
    getCheckin: (userId, routineId, date) =>
      read<{ at: string }>(userId, "checkin", `${routineId}|${date}`)?.at,
    putCheckin: (userId, routineId, date, at) =>
      write(userId, "checkin", `${routineId}|${date}`, { at }),
    getAsked: (userId, routineId, date) =>
      read<AskedCheckin>(userId, "asked", `${routineId}|${date}`),
    putAsked: (userId, routineId, date, asked) =>
      write(userId, "asked", `${routineId}|${date}`, asked),
    getWakeAsk: (userId, date) => read<WakeAsk>(userId, "wake_ask", date),
    putWakeAsk: (userId, date, ask) => write(userId, "wake_ask", date, ask),
    getFirstSeen: (userId) => read<{ at: string }>(userId, "first_seen", "")?.at,
    putFirstSeen: (userId, at) => write(userId, "first_seen", "", { at }),
    earliestJudgedDay: (userId) =>
      [...factsOf(userId).facts.keys()]
        .filter(
          (id) =>
            id.startsWith(idOf("wake_ask", "")) ||
            id.startsWith(idOf("reminder", MISSED_ID_PREFIX)),
        )
        .map((id) => id.slice(-10))
        .sort()[0],
  };

  const challenge = (challengeId: string): WakeChallenge | undefined => {
    const owner = challengeOwners.get(challengeId);
    return owner ? read<WakeChallenge>(owner, "wake_challenge", challengeId) : undefined;
  };
  const wakeStore: WakeStore = {
    get: challenge,
    put: (c) => {
      write(c.userId, "wake_challenge", c.challengeId, c);
      challengeOwners.set(c.challengeId, c.userId);
    },
    forDay: (userId, day) => {
      const id = read<{ challengeId: string }>(userId, "wake_day", day)?.challengeId;
      return id ? challenge(id) : undefined;
    },
    putDay: (userId, day, challengeId) => write(userId, "wake_day", day, { challengeId }),
  };

  const sleepStore: SleepStore = {
    get: (userId, key) => read<SleepNight>(userId, "sleep_night", key),
    put: (night) => write(night.userId, "sleep_night", sleepNightKey(night), night),
  };

  const habitStore: HabitStore = {
    recordDay: (userId, routineId, date, regular) =>
      write(userId, "habit_day", `${routineId}|${date}`, { regular }),
    isRegular: (userId, routineId, date) =>
      read<{ regular: boolean }>(userId, "habit_day", `${routineId}|${date}`)?.regular === true,
    hasProposed: (userId, key) => read(userId, "habit_proposal", key) !== undefined,
    markProposed: (userId, key) => write(userId, "habit_proposal", key, {}),
  };

  return { factPersistence, routineFacts, wakeStore, sleepStore, habitStore };
}
