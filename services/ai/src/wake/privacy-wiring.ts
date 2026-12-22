import { parseEvent, type EventEnvelope, type EventPayload } from "@my-wife/contracts";
import { subject } from "@my-wife/service-kit";
import type { FaultSource } from "../evidence/draft-service";
import type { WakeService } from "./wake-service";

export interface EventSource {
  subscribe(subject: string): AsyncIterable<{ string(): string }> & { unsubscribe(): void };
}

export interface WakePrivacyOptions {
  nats: EventSource;
  prefix: string;
  wake: WakeService;
  /** Where a final fault is looked up when no photo was tied to it. */
  faults: FaultSource;
  now: () => Date;
  /** How often expired and no longer consented photos are looked for; a technical value. */
  sweepIntervalMs: number;
  log: { warn(o: object, m: string): void };
}

type Handler = (o: WakePrivacyOptions, event: EventEnvelope) => Promise<unknown>;

const HANDLERS: Record<string, Handler> = {
  "consent.revoked": async ({ wake }, { userId, payload }) => {
    if ((payload as EventPayload<"consent.revoked">).kind === "wake_photo")
      await wake.deleteAllFor(userId);
  },
  "fault.opened": async ({ wake }, { userId, payload }) => {
    const p = payload as EventPayload<"fault.opened">;
    if (p.type === "wake_late") await wake.linkWakeFault(userId, p.faultId, new Date(p.occurredAt));
  },
  // A fault that is final at detection is never announced as opened, so its photo is tied here.
  "fault.final": async ({ wake, faults }, { userId, payload }) => {
    const { faultId } = payload as EventPayload<"fault.final">;
    if ((await wake.faultFinal(userId, faultId)) > 0 || !(await wake.hasPhotos(userId))) return;
    const fault = await faults.get(userId, faultId);
    if (fault?.type !== "wake_late") return;
    await wake.linkWakeFault(userId, faultId, new Date(fault.occurredAt));
    await wake.faultFinal(userId, faultId);
  },
};

/**
 * Deletes kept wake photos on time: on `consent.revoked`, on the fault becoming final, and by a
 * sweep for retention. No queue group: each process holds its own photos, so each needs the event.
 */
export function startWakePrivacy(o: WakePrivacyOptions): { stop(): void } {
  const failed = (message: string) => (error: unknown) =>
    o.log.warn({ errorName: error instanceof Error ? error.name : "unknown" }, message);
  const subscriptions = Object.entries(HANDLERS).map(([type, handle]) => {
    const sub = o.nats.subscribe(subject(o.prefix, type));
    void (async () => {
      for await (const msg of sub) {
        try {
          const parsed = parseEvent(JSON.parse(msg.string()));
          if (parsed.success && parsed.data.type === type) await handle(o, parsed.data);
          else o.log.warn({ type }, "dropped invalid event");
        } catch (error) {
          failed("wake photo event handler failed")(error);
        }
      }
    })().catch(failed("wake photo consumer stopped"));
    return sub;
  });
  const timer = setInterval(() => {
    void o.wake.purgeExpired(o.now()).catch(failed("wake photo retention sweep failed"));
    void o.wake.purgeRevoked().catch(failed("wake photo consent sweep failed"));
  }, o.sweepIntervalMs);
  return {
    stop: () => {
      clearInterval(timer);
      for (const sub of subscriptions) sub.unsubscribe();
    },
  };
}
