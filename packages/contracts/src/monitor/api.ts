import { z } from "zod";
import { ApiErrorSchema, IdSchema, IsoDateTimeSchema, okOrError } from "../common";
import { BlockFaultTypeSchema, HardSignalSchema } from "../rules/enums";
import {
  MonitoringProfileSchema,
  MonitorErrorCodeSchema,
  ReasonKindSchema,
  SignalSchema,
} from "./enums";

export const MonitorStartSessionRequestSchema = z.object({
  taskId: IdSchema.nullable(),
  profile: MonitoringProfileSchema,
  deviceId: z.string().min(1),
  /** What the browser reports for the camera; `blocked` refuses a camera session at level `full`. */
  cameraPermission: z.enum(["granted", "blocked"]).optional(),
});
export const MonitorStartSessionResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), data: z.object({ sessionId: IdSchema, startedAt: IsoDateTimeSchema }) }),
  z.object({
    ok: z.literal(false),
    error: ApiErrorSchema.extend({ code: MonitorErrorCodeSchema }),
  }),
]);

/** Heartbeat carries filtered events only: type, timestamps, confidence. Never an image. */
export const FocusEventSchema = z
  .object({
    type: SignalSchema,
    startedAt: IsoDateTimeSchema,
    endedAt: IsoDateTimeSchema.optional(),
    confidence: z.number().min(0).max(1),
  })
  .strict();
export const HeartbeatRequestSchema = z
  .object({
    sessionId: IdSchema,
    sentAt: IsoDateTimeSchema,
    events: z.array(FocusEventSchema).default([]),
  })
  .strict();

export const GiveReasonRequestSchema = z.object({
  ticketId: IdSchema,
  kind: ReasonKindSchema,
  text: z.string().max(500).optional(),
});
export const StartBreakRequestSchema = z.object({ sessionId: IdSchema });

/** The hard signals a reason ticket can be opened for. */
export const TicketSignalSchema = z.enum([
  ...HardSignalSchema.options,
  ...BlockFaultTypeSchema.options,
]);
export type TicketSignal = z.infer<typeof TicketSignalSchema>;

/**
 * `GET /tickets/open`: the signed-in user's reason ticket that can still be answered and is due
 * first, or `null`. `answerBy` is the server time the current stage of the urgent escalation ends;
 * `signal` is what opened the ticket.
 */
export const OpenReasonTicketResponseSchema = okOrError(
  z.object({
    ticket: z
      .object({
        id: IdSchema,
        answerBy: IsoDateTimeSchema,
        signal: TicketSignalSchema.optional(),
      })
      .nullable(),
  }),
);
