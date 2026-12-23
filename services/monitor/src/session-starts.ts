/**
 * When each monitoring session started and ended. Sessions themselves live in memory; without this
 * record a restart of `monitor` would raise `late_start` for a user who started on time.
 */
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

export type StartStore = DurableStore<SessionStart>;
export type StartBackend = Backend<SessionStart>;

const keyOf = (s: SessionStart) => s.sessionId;

export const createMemoryStartStore = (): StartStore => createMemoryStore(keyOf);

export const createDurableStartStore = (
  backend: StartBackend,
  onError: (err: unknown) => void,
): StartStore => createDurableStore(keyOf, backend, onError);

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
  store.whenReady(() => {
    const known = store.get(sessionId);
    if (!known || known.userId !== userId) return;
    const next = { ...time, ...known };
    if (next.startedAt !== known.startedAt || next.endedAt !== known.endedAt) store.put(next);
  });
}
