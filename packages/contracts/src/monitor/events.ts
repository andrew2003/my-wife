import { z } from "zod";
import { AskPayloadSchema } from "../budget/events";
import { IdSchema, IsoDateTimeSchema } from "../common";
import { FaultTypeSchema } from "../rules/enums";
import { ReasonKindSchema, SignalClassSchema, SignalSchema, SupervisionLevelSchema } from "./enums";

const sessionRef = z.object({ sessionId: IdSchema });

export const monitorEvents = {
  "monitor.session_started": sessionRef.extend({ taskId: IdSchema.nullable() }),
  "monitor.session_ended": sessionRef.extend({ endedAt: IsoDateTimeSchema }),
  "focus.signal_detected": z.object({
    sessionId: IdSchema,
    signal: SignalSchema,
    signalClass: SignalClassSchema,
    startedAt: IsoDateTimeSchema,
    confidence: z.number().min(0).max(1),
  }),
  /** Hard signals only. */
  "fault.detected": z.object({
    signalRef: z.string().min(1),
    type: FaultTypeSchema,
    occurredAt: IsoDateTimeSchema,
    reason: z.enum(["none", "given"]),
    reasonRef: IdSchema.nullable(),
    reasonKind: ReasonKindSchema.nullable(),
    overlapsOutage: z.boolean(),
    /** When the signal ended; null while it goes on (`fault.signal_ended` follows). ADR 0137. */
    signalEndedAt: IsoDateTimeSchema.nullable().optional(),
    /** Per-routine weight (`routine.commit.<routine>`); wins over the global weight. */
    weight: z.number().int().nonnegative().optional(),
    /** The focus session the signal came from, so rules can list faults by session. */
    sessionId: IdSchema.optional(),
    /** The timetable block the signal came from; rules derives the span itself. */
    block: z
      .object({
        title: z.string().min(1).max(200),
        expectedAt: IsoDateTimeSchema,
        actualAt: IsoDateTimeSchema.nullable(),
      })
      .optional(),
  }),
  /** The end of a signal that was still going on when its fault was detected. ADR 0137. */
  "fault.signal_ended": z.object({ signalRef: z.string().min(1), endedAt: IsoDateTimeSchema }),
  "reason.given": z.object({
    ticketId: IdSchema,
    signalRef: z.string().min(1),
    kind: ReasonKindSchema,
    givenAt: IsoDateTimeSchema,
  }),
  "reason.expired": z.object({ ticketId: IdSchema, signalRef: z.string().min(1) }),
  /** An urgent message was delivered. `rules` starts the silence limit here. ADR 0147. */
  "urgent.sent": z.object({
    ticketId: IdSchema,
    channel: z.enum(["web", "chat"]),
    /** The signal of the ticket's fault; absent on an older event. */
    signalRef: z.string().min(1).optional(),
  }),
  "break.started": sessionRef.extend({ maxMinutes: z.number().int().positive() }),
  "break.ended": sessionRef,
  "supervision.level_changed": z.object({
    from: SupervisionLevelSchema,
    to: SupervisionLevelSchema,
    cause: z.enum(["taper_accepted", "user_stricter", "user_looser", "consent_revoked"]),
    effectiveFrom: IsoDateTimeSchema,
  }),
  "ask.supervision_taper": AskPayloadSchema,
};
