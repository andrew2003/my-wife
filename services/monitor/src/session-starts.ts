/**
 * When each monitoring session started and ended. Sessions themselves live in memory; without this
 * record a restart of `monitor` would raise `late_start` for a user who started on time.
 *
 * A start is also written ahead to a journal that does not depend on the database, so that one made
 * while the database is down is not lost when `monitor` restarts before it is stored (#1593).
 */
import { randomUUID } from "node:crypto";
import { createDurableStore, createMemoryStore } from "./durable-store";
import type { Backend, DurableStore } from "./durable-store";

export interface SessionStart {
  sessionId: string;
  userId: string;
  /** Server time the session counts from: the first camera signal of a camera session. */
  startedAt?: string;
  endedAt?: string;
  /** True for a camera session: it sends heartbeats, so silence is a fact about it. */
  heartbeats?: boolean;
  /** Start of the first `monitor` process that no longer held the session. */
  lostAt?: string;
  /** Latest heartbeat heard from the session after it was lost. */
  lastSignAt?: string;
}

/** What was seen of a start. `heartbeats` is set by the opening of a session only. */
export interface StartObservation {
  userId: string;
  sessionId: string;
  startedAt?: string;
  heartbeats?: boolean;
}

export interface StartEntry extends StartObservation {
  /** The process that wrote the entry; it applies its own entries itself. */
  writer: string;
}

export interface StartJournal {
  /** Resolves with the id of the entry once it survives a restart. */
  append(entry: StartEntry): Promise<number>;
  read(): Promise<{ id: number; entry: StartEntry }[]>;
  /** Removing an entry that is gone is not an error. */
  remove(id: number): Promise<void>;
}

export type StartStore = DurableStore<SessionStart> & {
  /** Writes an observation ahead of the database. Call it before the `put` it leads to. */
  journal(observation: StartObservation): void;
  /** Resolves once every observation so far is journaled, or has failed to be; never rejects. */
  journaled(): Promise<void>;
  /**
   * For a session whose stored values are known and that nothing is about to write: leaves no time
   * in the journal for it.
   */
  settle(sessionId: string): void;
};
export type StartBackend = Backend<SessionStart>;

const keyOf = (s: SessionStart) => s.sessionId;

const noJournal = { journal: () => {}, journaled: async () => {}, settle: () => {} };

export const createMemoryStartStore = (): StartStore => ({
  ...createMemoryStore(keyOf),
  ...noJournal,
});

export function createDurableStartStore(
  backend: StartBackend,
  onError: (err: unknown) => void,
  journal?: StartJournal,
): StartStore {
  if (!journal) return { ...createDurableStore(keyOf, backend, onError), ...noJournal };
  const journaling = journaledBackend(backend, journal, onError);
  const store = createDurableStore(keyOf, journaling.backend, onError);
  return {
    ...store,
    journal: journaling.write,
    journaled: journaling.journaled,
    settle(sessionId) {
      if (!journaling.holds(sessionId)) return;
      const record = store.get(sessionId);
      // A write is what removes an entry; without a record there is nothing to write.
      if (record) store.put(record);
      else journaling.discard(sessionId);
    },
  };
}

/** What the journal knows that the stored record does not; a stored value is never replaced. */
function recovered(known: SessionStart | undefined, e: StartEntry): SessionStart | undefined {
  const { sessionId, userId, startedAt, heartbeats } = e;
  const seen = {
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(heartbeats === undefined ? {} : { heartbeats }),
  };
  if (known) {
    const next = { ...seen, ...known };
    const same = next.startedAt === known.startedAt && next.heartbeats === known.heartbeats;
    return known.userId === userId && !same ? next : undefined;
  }
  // A time alone creates nothing: only the opening of a session does.
  return heartbeats === undefined ? undefined : { sessionId, userId, ...seen };
}

/**
 * The backend with the journal around it. Loading first stores what an earlier process journaled
 * and could not store; an entry is removed once the database has what it says.
 */
function journaledBackend(
  backend: StartBackend,
  journal: StartJournal,
  onError: (err: unknown) => void,
) {
  const writer = randomUUID();
  type Pending = { sessionId: string; opening: boolean; id: Promise<number | undefined> };
  const pending = new Set<Pending>();

  const remove = async (id: number) => {
    try {
      await journal.remove(id);
    } catch (err) {
      // Left behind, it is applied again by a later process, which changes nothing.
      onError(err);
    }
  };
  const forget = async (entries: Pending[]) => {
    for (const p of entries) {
      pending.delete(p);
      const id = await p.id;
      if (id !== undefined) await remove(id);
    }
  };
  const of = (sessionId: string) => [...pending].filter((p) => p.sessionId === sessionId);

  const write = (observation: StartObservation) => {
    const { sessionId } = observation;
    const opening = observation.heartbeats !== undefined;
    // While the database is down the same signal is heard again and again.
    if (of(sessionId).some((p) => p.opening === opening)) return;
    const id = journal.append({ ...observation, writer }).catch((err: unknown) => {
      onError(err);
      return undefined;
    });
    const entry = { sessionId, opening, id };
    pending.add(entry);
    // One that was not written is tried again when it is next observed.
    void id.then((written) => written === undefined && pending.delete(entry));
  };

  const load = async () => {
    const rows = new Map((await backend.load()).map((r) => [r.sessionId, r]));
    const left = (await journal.read()).filter(({ entry }) => entry.writer !== writer);
    // Openings first: a time only completes a record.
    left.sort((a, b) => +(a.entry.heartbeats === undefined) - +(b.entry.heartbeats === undefined));
    const changed = new Set<string>();
    for (const { entry } of left) {
      const next = recovered(rows.get(entry.sessionId), entry);
      if (!next) continue;
      rows.set(entry.sessionId, next);
      changed.add(entry.sessionId);
    }
    for (const sessionId of changed) await backend.save(rows.get(sessionId)!);
    for (const { id } of left) await remove(id);
    return [...rows.values()];
  };

  return {
    write,
    holds: (sessionId: string) => of(sessionId).length > 0,
    /** Drops the entries of a session without a record, unless its opening is about to make one. */
    discard(sessionId: string) {
      const entries = of(sessionId);
      if (!entries.some((p) => p.opening)) void forget(entries);
    },
    journaled: async () => void (await Promise.all([...pending].map((p) => p.id))),
    backend: {
      load,
      async save(s: SessionStart) {
        // Only what was journaled before this write is in it.
        const covered = of(s.sessionId);
        await backend.save(s);
        await forget(covered);
      },
      async delete(sessionId: string) {
        const covered = of(sessionId);
        await backend.delete(sessionId);
        await forget(covered);
      },
    },
  };
}

/** How long an ended record is kept; a block lies within one day. A technical limit. */
const KEEP_ENDED_MS = 48 * 60 * 60 * 1000;

/**
 * Records a session opened at `at`. Only one session per user is active, so it ends the user's
 * other open records. Safe to repeat: what is already known about the session stays, except that
 * a session held again is no longer lost.
 */
export function openSessionRecord(
  store: StartStore,
  session: Pick<SessionStart, "sessionId" | "userId" | "startedAt" | "heartbeats">,
  at: string,
): void {
  const { sessionId, userId, startedAt, heartbeats = false } = session;
  if (!store.get(sessionId)) store.journal({ sessionId, userId, startedAt, heartbeats });
  store.whenReady(() => {
    // A redelivered start says nothing new and must not end a later session.
    const known = store.get(session.sessionId);
    if (known) {
      if (known.userId === session.userId && known.lostAt !== undefined) {
        const held = { ...known };
        delete held.lostAt;
        store.put(held);
      }
      return;
    }
    for (const other of store.all()) {
      if (other.userId !== session.userId) continue;
      if (other.endedAt === undefined) store.put({ ...other, endedAt: at });
      else if (Date.parse(at) - Date.parse(other.endedAt) > KEEP_ENDED_MS) {
        store.remove(other.sessionId);
      }
    }
    store.put(session);
  });
}

/** Keeps the first start and the first end known for a session of the user. */
export function noteSessionTime(
  store: StartStore,
  userId: string,
  sessionId: string,
  time: { startedAt?: string; endedAt?: string },
): void {
  if (time.startedAt !== undefined && store.get(sessionId)?.startedAt === undefined) {
    store.journal({ userId, sessionId, startedAt: time.startedAt });
  }
  store.whenReady(() => {
    const known = store.get(sessionId);
    if (!known || known.userId !== userId) return;
    const next = { ...time, ...known };
    if (next.startedAt !== known.startedAt || next.endedAt !== known.endedAt) store.put(next);
  });
}
