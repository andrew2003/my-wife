/**
 * The six-digit link code (ADR 0022 amendment, ADR 0068), shared by Telegram and Discord: the bot
 * sends it to one chat, the user types it in the web, and confirming it links that chat.
 */
import { randomInt, timingSafeEqual } from "node:crypto";
import { notifyEvents, type ChannelKind } from "@my-wife/contracts";
import { blindIndex } from "../push/secret-box";
import type { ChannelLinkStore, PublishedEvent } from "./channel-service";

/** The code a bot has sent and that still waits to be typed in the web. */
export interface PendingCode {
  /** Keyed hash of the code; null when none is pending. */
  codeHash: string | null;
  codeExpiresAt: string | null;
  /** The chat the code was sent to; confirming links exactly this one. */
  codeChatId: string | null;
  /** Confirmations tried against this code. */
  codeAttempts: number;
}

export const NO_PENDING_CODE: PendingCode = {
  codeHash: null,
  codeExpiresAt: null,
  codeChatId: null,
  codeAttempts: 0,
};

export interface AttemptCount {
  codeAttempts: number;
  windowAttempts: number;
}

/** A user's confirmations of one channel since `startedAt`. */
export interface AttemptWindow {
  startedAt: Date;
  attempts: number;
}

/** The pending-code part of a bot store. */
export interface PendingCodeStore {
  setCode(userId: string, pending: PendingCode): void | Promise<void>;
  /**
   * Atomically counts one confirmation, against the pending code and against the user's daily
   * budget. The budget is kept apart from the record, so no new code or `save` resets it.
   */
  countAttempt(userId: string, now: Date): AttemptCount | Promise<AttemptCount>;
  /** Atomically drops the pending code if it is still `codeHash`; false when someone else did. */
  claimCode(userId: string, codeHash: string): boolean | Promise<boolean>;
}

export const DEFAULT_CODE_TTL_MINUTES = 15;
export const DEFAULT_CODE_MAX_ATTEMPTS = 5;
/**
 * Confirmations per user and channel in one window. Whoever owns the bot can have new codes sent
 * to any chat of it, so the per-code limit alone would not stop guessing.
 */
export const DEFAULT_WINDOW_MAX_ATTEMPTS = 10;
export const ATTEMPT_WINDOW_MS = 24 * 60 * 60_000;

export const nextAttemptWindow = (window: AttemptWindow | undefined, now: Date): AttemptWindow =>
  window && now.getTime() - window.startedAt.getTime() < ATTEMPT_WINDOW_MS
    ? { startedAt: window.startedAt, attempts: window.attempts + 1 }
    : { startedAt: now, attempts: 1 };

export type ConfirmFailure =
  "invalid_code" | "code_expired" | "too_many_attempts" | "event_unavailable";

export class LinkCodeError extends Error {
  constructor(readonly reason: ConfirmFailure) {
    super(reason);
  }
}

const hashOf = (key: Buffer, userId: string, code: string) => blindIndex(key, `${userId}:${code}`);

export function newLinkCode(
  key: Buffer,
  userId: string,
  chatId: string,
  now: Date,
  ttlMinutes = DEFAULT_CODE_TTL_MINUTES,
): { code: string; pending: PendingCode } {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  return {
    code,
    pending: {
      codeHash: hashOf(key, userId, code),
      codeExpiresAt: new Date(now.getTime() + ttlMinutes * 60_000).toISOString(),
      codeChatId: chatId,
      codeAttempts: 0,
    },
  };
}

export interface ConfirmInput {
  channel: ChannelKind;
  userId: string;
  code: string;
  pending: PendingCode | undefined;
  store: PendingCodeStore;
  links: ChannelLinkStore;
  secretKey: Buffer;
  now: Date;
  maxAttempts?: number;
  maxWindowAttempts?: number;
  publish: (event: PublishedEvent) => Promise<void>;
}

/** Links the chat the code was sent to and publishes `channel.linked`; returns that chat. */
export async function confirmLinkCode(input: ConfirmInput): Promise<string> {
  const { channel, userId, pending, store, links } = input;
  if (!pending?.codeHash || !pending.codeExpiresAt || !pending.codeChatId) {
    throw new LinkCodeError("invalid_code");
  }
  if (input.now.getTime() >= Date.parse(pending.codeExpiresAt)) {
    throw new LinkCodeError("code_expired");
  }
  const count = await store.countAttempt(userId, input.now);
  if (
    count.codeAttempts > (input.maxAttempts ?? DEFAULT_CODE_MAX_ATTEMPTS) ||
    count.windowAttempts > (input.maxWindowAttempts ?? DEFAULT_WINDOW_MAX_ATTEMPTS)
  ) {
    throw new LinkCodeError("too_many_attempts");
  }
  const given = Buffer.from(hashOf(input.secretKey, userId, input.code));
  const wanted = Buffer.from(pending.codeHash);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    throw new LinkCodeError("invalid_code");
  }
  if (!(await store.claimCode(userId, pending.codeHash))) throw new LinkCodeError("invalid_code");

  const externalId = pending.codeChatId;
  await links.add({ userId, channel, externalId });
  try {
    await input.publish({
      name: "channel.linked",
      payload: notifyEvents["channel.linked"].parse({ channel }),
      context: { channel, externalId, userId },
    });
  } catch {
    // Without the event the rest of the system would never learn of the link: undo, retry later.
    await links.remove(userId, channel);
    await store.setCode(userId, pending);
    throw new LinkCodeError("event_unavailable");
  }
  return externalId;
}
