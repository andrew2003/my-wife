import { parseEvent, type EventEnvelope, type SettingKey } from "@my-wife/contracts";
import { subject } from "@my-wife/service-kit";
import { applyTimeZoneSwitch } from "./cycle-week";

export const ONBOARDING_SUBJECT = "onboarding.step_completed";
export const RECEIPT_SUBJECT = "receipt.parsed";
export const TEST_READ_SUBJECT = "receipt.test_read";
export const RECEIPT_UNKNOWN_SUBJECT = "receipt.unknown";
export const RECEIPT_FAILED_SUBJECT = "receipt.failed";
export const REPLY_RECEIVED_SUBJECT = "notify.reply_received";
export const CONTRACT_SIGNED_SUBJECT = "contract.signed";
export const WEEK_CLOSED_SUBJECT = "week.closed";
export const WEEK_PLANNED_SUBJECT = "week.planned";
/** Replicas of budget share one queue group so each event is handled once. */
export const BUDGET_QUEUE_GROUP = "budget";

export interface MessageLike {
  string(): string;
}

/**
 * The slice of a NATS connection the consumer needs; core NATS, not JetStream. Receipt events are
 * consumed durably instead, see receipt-stream.ts.
 */
export interface SubscribeLike {
  subscribe(subject: string, opts: { queue: string }): AsyncIterable<MessageLike>;
}

export interface ConsumerLog {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/**
 * Consumes one event type under the subject prefix. Payloads are validated with `parseEvent`;
 * invalid or unexpected messages are dropped and a handler failure is logged, never fatal.
 * Resolves when the subscription ends.
 */
export async function runEventConsumer(opts: {
  nats: SubscribeLike;
  prefix: string;
  type: string;
  handler: (event: EventEnvelope) => Promise<void>;
  log: ConsumerLog;
  /** Waits before each retry of a failed handler; none by default (the failure is only logged). */
  retryDelaysMs?: readonly number[];
  /** Test seam for the waits. */
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const delays = opts.retryDelaysMs ?? [];
  const sub = opts.nats.subscribe(subject(opts.prefix, opts.type), {
    queue: BUDGET_QUEUE_GROUP,
  });
  for await (const msg of sub) {
    try {
      const parsed = parseEvent(JSON.parse(msg.string()));
      if (!parsed.success) {
        opts.log.warn({ error: parsed.error }, "dropped invalid event");
        continue;
      }
      if (parsed.data.type !== opts.type) {
        opts.log.warn({ type: parsed.data.type }, "dropped unexpected event type");
        continue;
      }
      const event = parsed.data;
      for (let attempt = 0; ; attempt++) {
        try {
          await opts.handler(event);
          break;
        } catch (err) {
          opts.log.error({ err, type: opts.type, attempt }, "event handler failed");
          if (attempt >= delays.length) break;
          await sleep(delays[attempt] as number);
        }
      }
    } catch (err) {
      opts.log.error({ err, type: opts.type }, "event handler failed");
    }
  }
}

/** Waits between attempts to create a first draft while identity cannot be read. */
export const ONBOARDING_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000, 300_000] as const;

/** Consumes `onboarding.step_completed`. */
export function runOnboardingConsumer(opts: Omit<Parameters<typeof runEventConsumer>[0], "type">) {
  return runEventConsumer({ ...opts, type: ONBOARDING_SUBJECT });
}

/**
 * Reads the user's effective settings (registry defaults merged with overrides) from identity.
 * The gateway convention is the `x-user-id` header on internal calls. Returns an empty object
 * on any failure so the sample budget falls back to defaults rather than blocking onboarding.
 */
export function createSettingsReader(opts: {
  identityUrl: string;
  fetchFn?: typeof fetch;
  /** The clock at the edge; the zone in force depends on it. Defaults to the system clock. */
  now?: () => Date;
  /** Throw when settings cannot be read, instead of returning {} (defaults). */
  strict?: boolean;
}): (userId: string) => Promise<Partial<Record<SettingKey, unknown>>> {
  const doFetch = opts.fetchFn ?? fetch;
  const now = opts.now ?? (() => new Date());
  const unreadable = (why: string) => {
    if (opts.strict) throw new Error(`settings unreadable: ${why}`);
    return {};
  };
  const headers = (userId: string) => ({ headers: { "x-user-id": userId } });
  /** The latest zone switch-over; any failure means none, as the zone itself is still read. */
  const readSwitch = async (userId: string): Promise<unknown> => {
    try {
      const res = await doFetch(`${opts.identityUrl}/settings/time-zone-switch`, headers(userId));
      if (!res.ok) return undefined;
      const body = (await res.json()) as { ok?: boolean; data?: { switch?: unknown } };
      return body.ok ? body.data?.switch : undefined;
    } catch {
      return undefined;
    }
  };
  return async (userId) => {
    try {
      const res = await doFetch(`${opts.identityUrl}/settings`, headers(userId));
      if (!res.ok) return unreadable(`identity answered ${res.status}`);
      const body = (await res.json()) as { ok?: boolean; data?: { values?: unknown } };
      const values = body.data?.values;
      if (!body.ok || !values || typeof values !== "object") return unreadable("bad body");
      // A running week keeps its closing instant: the old zone applies until it has closed.
      return applyTimeZoneSwitch(
        values as Partial<Record<SettingKey, unknown>>,
        await readSwitch(userId),
        now(),
      );
    } catch (err) {
      if (opts.strict) throw err;
      return {};
    }
  };
}
