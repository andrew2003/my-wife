/**
 * The fault signals whose end `rules` has not been told yet. Unlike sessions and tickets they
 * outlive a restart of `monitor`, or the evidence period of the fault would stay open (ADR 0137).
 */
import type { TicketSignal } from "@my-wife/contracts";
import { createDurableStore, createMemoryStore } from "./durable-store";
import type { Backend, DurableStore } from "./durable-store";

export interface OpenSignal {
  signalRef: string;
  userId: string;
  /** The block id for a late start. */
  sessionId: string;
  signal: TicketSignal;
  occurredAt: string;
  /** Late start only: the end of the block, the latest the signal can last. */
  blockEndsAt?: string;
  /** Set once the end is known; the signal is removed when `rules` was told. */
  endedAt?: string;
}

export type SignalStore = DurableStore<OpenSignal>;
export type SignalBackend = Backend<OpenSignal>;

const keyOf = (s: OpenSignal) => s.signalRef;

export const createMemorySignalStore = (): SignalStore => createMemoryStore(keyOf);

export const createDurableSignalStore = (
  backend: SignalBackend,
  onError: (err: unknown) => void,
): SignalStore => createDurableStore(keyOf, backend, onError);
