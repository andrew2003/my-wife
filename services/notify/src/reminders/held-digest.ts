/**
 * Sends the messages held by quiet hours as one chat message, at `notify.morning_digest_time` or
 * after quiet hours if they still run then (#1470, spec 31 section 1). What misses that time goes
 * with the next digest. The messages are already listed in Messages, so no entry is added.
 */
import { notifyEvents, SETTINGS, type ChannelKind, type OutboundMessage } from "@my-wife/contracts";
import {
  DEFAULT_RETRY_BACKOFF_SECONDS,
  isInQuietHours,
  type DigestKind,
  type DispatchEvent,
  type DispatchSettings,
} from "../dispatch/dispatcher";
import { renderMessage } from "../i18n";
import type { HeldMessage, HeldStore } from "./held-store";

/** Longest text each chat accepts: a transport limit, not a business setting. */
const CHAT_TEXT_LIMIT: Record<ChannelKind, number> = { telegram: 4096, discord: 2000 };

export interface HeldDigestDeps {
  held: HeldStore;
  now: () => Date;
  settings: (userId: string) => Promise<DispatchSettings>;
  channel: (userId: string) => Promise<ChannelKind | undefined>;
  /** Resolves false with no linked chat; throws when the chat refuses. */
  deliver: (userId: string, message: OutboundMessage) => Promise<unknown>;
  markDigested: (userId: string, messageIds: string[]) => Promise<void>;
  publish: (userId: string, event: DispatchEvent, error?: unknown) => Promise<void>;
  log: { warn(obj: object, msg: string): void };
}

function localParts(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    time: `${get("hour")}:${get("minute")}`,
  };
}

/** The digest, if any, whose time was reached after `since`. `now` is outside quiet hours. */
function digestDue(since: Date, now: Date, settings: DispatchSettings): DigestKind | undefined {
  const { quietHours, timeZone } = settings;
  const isQuietTime = (time: string) =>
    isInQuietHours(new Date(`1970-01-01T${time}:00Z`), quietHours, "UTC");
  const morning = settings.morningDigestTime ?? SETTINGS["notify.morning_digest_time"].default;
  const evening = settings.eveningDigestTime ?? SETTINGS["notify.evening_digest_time"].default;
  const times: [DigestKind, string][] = [
    ["morning", isQuietTime(morning) ? quietHours.to : morning],
  ];
  if (!isQuietTime(evening)) times.push(["evening", evening]);

  const today = localParts(now, timeZone);
  const yesterday = localParts(new Date(now.getTime() - 24 * 60 * 60_000), timeZone).date;
  const from = localParts(since, timeZone);
  return times
    .map(([kind, time]) => ({
      kind,
      at: `${time <= today.time ? today.date : yesterday} ${time}`,
    }))
    .filter(({ at }) => at > `${from.date} ${from.time}`)
    .sort((a, b) => a.at.localeCompare(b.at))
    .at(-1)?.kind;
}

/** Joins one line per message, split only where the chat's length limit requires it. */
function chunksOf(lines: { id: string; line: string }[], limit: number) {
  const chunks: { text: string; ids: string[] }[] = [];
  for (const { id, line } of lines) {
    let rest = line;
    while (rest.length > limit) {
      chunks.push({ text: rest.slice(0, limit), ids: [] });
      rest = rest.slice(limit);
    }
    const last = chunks.at(-1);
    if (last && last.ids.length > 0 && last.text.length + 1 + rest.length <= limit) {
      last.text += `\n${rest}`;
      last.ids.push(id);
    } else {
      chunks.push({ text: rest, ids: [id] });
    }
  }
  return chunks;
}

export function createHeldDigest(deps: HeldDigestDeps) {
  const failures = new Map<string, { attempts: number; nextAt: number }>();

  /** Messages per user that the chat took and whose record is still to be written. */
  const taken = new Map<string, Set<string>>();

  async function digested(userId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await deps.markDigested(userId, ids);
    await deps.held.remove(userId, ids);
  }

  /** Never throws: a failed write is tried again on the next run, without sending again. */
  async function recordTaken(userId: string): Promise<void> {
    const ids = [...(taken.get(userId) ?? [])];
    try {
      await digested(userId, ids);
      taken.delete(userId);
    } catch (err) {
      deps.log.warn({ err }, "could not record a sent digest of held messages");
    }
  }

  async function send(userId: string): Promise<void> {
    await recordTaken(userId);
    const settings = await deps.settings(userId);
    const now = deps.now();
    if (isInQuietHours(now, settings.quietHours, settings.timeZone)) return;
    const failed = failures.get(userId);
    if (failed && now.getTime() < failed.nextAt) return;

    const due: (HeldMessage & { kind: DigestKind })[] = [];
    for (const held of await deps.held.list(userId)) {
      // A question needs its buttons, so it is sent on its own (questions/held-questions.ts).
      if (held.message.class === "question") continue;
      if (taken.get(userId)?.has(held.message.id)) continue;
      const kind = digestDue(new Date(held.since), now, settings);
      if (kind) due.push({ ...held, kind });
    }
    if (due.length === 0) return;
    due.sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt));
    const ids = due.map((d) => d.message.id);
    const channel = await deps.channel(userId);
    if (!channel) return digested(userId, ids);

    const lines = due.map(({ message }) => ({
      id: message.id,
      line: `${localParts(new Date(message.createdAt), settings.timeZone).time} ${renderMessage(
        message.message,
        message.locale,
      ).replace(/\s*\n\s*/g, " ")}`,
    }));
    const first = due[0]!.message;
    const messageId = `held-digest-${userId}-${first.id}`;
    const unsent = new Set(ids);
    try {
      for (const [i, chunk] of chunksOf(lines, CHAT_TEXT_LIMIT[channel]).entries()) {
        // The text is already rendered: an unknown locale key is sent as it is.
        await deps.deliver(userId, {
          id: `${messageId}-${i}`,
          class: "digest",
          message: { key: chunk.text, params: {} },
          locale: first.locale,
          sourceService: "notify",
          isWakeUp: false,
          createdAt: now.toISOString(),
        });
        for (const id of chunk.ids) {
          unsent.delete(id);
          taken.set(userId, (taken.get(userId) ?? new Set()).add(id));
        }
        await recordTaken(userId);
      }
    } catch (err) {
      deps.log.warn({ err }, "could not send the digest of held messages");
      const attempts = (failed?.attempts ?? 0) + 1;
      const retries = settings.deliveryRetries ?? SETTINGS["notify.delivery_retries"].default;
      if (attempts <= retries) {
        const backoff = DEFAULT_RETRY_BACKOFF_SECONDS;
        const delay = backoff[Math.min(attempts, backoff.length) - 1]!;
        failures.set(userId, { attempts, nextAt: now.getTime() + delay * 1000 });
        return;
      }
      failures.delete(userId);
      await deps.held.defer(userId, [...unsent], now.toISOString());
      await deps.publish(
        userId,
        {
          name: "notify.delivery_failed",
          payload: notifyEvents["notify.delivery_failed"].parse({ messageId, channel, attempts }),
        },
        err,
      );
      return;
    }
    failures.delete(userId);
    await deps.publish(userId, {
      name: "digest.sent",
      payload: notifyEvents["digest.sent"].parse({
        digest: due.at(-1)!.kind,
        itemCount: ids.length,
      }),
    });
  }

  return {
    async run(): Promise<void> {
      for (const userId of await deps.held.userIds()) {
        try {
          await send(userId);
        } catch (err) {
          // One user's failure must not stop the others.
          deps.log.warn({ err }, "held message digest failed");
        }
      }
    },
  };
}
