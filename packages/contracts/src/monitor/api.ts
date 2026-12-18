import { z } from "zod";
import { ApiErrorSchema, IdSchema, IsoDateTimeSchema, okOrError } from "../common";
import { BlockFaultTypeSchema, HardSignalSchema } from "../rules/enums";
import {
  MonitoringProfileSchema,
  MonitorErrorCodeSchema,
  ReasonKindSchema,
  ReasonTicketStateSchema,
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

/** `POST /sessions/:id/end` (no body); refusal 404 `monitor.session_not_found`. */
export const MonitorEndSessionResponseSchema = okOrError(
  z.object({ sessionId: IdSchema, endedAt: IsoDateTimeSchema.nullable() }),
);

/**
 * `POST /breaks/start` and `POST /breaks/end` (body `StartBreakRequestSchema`). Refusals: 404
 * `session.not_found`, 409 with a break code such as `break.quota_exceeded`.
 */
export const MonitorBreakResponseSchema = okOrError(
  z.object({ breakId: IdSchema, allowedUntil: IsoDateTimeSchema }),
);

/**
 * `POST /heartbeat`: the soft-signal nudges to show, each with a locale key. Refusals: 404
 * `monitor.session_not_found`, 409 `monitor.session_ended`.
 */
export const HeartbeatResponseSchema = okOrError(
  z.object({
    nudges: z.array(z.object({ signal: SignalSchema, messageKey: z.string().min(1) })),
  }),
);

/**
 * `POST /reasons`: how the ticket was answered. `scoredAs` is `silence` when the user is over the
 * reason quota, and then `messageKey` explains it. Refusals: 404 `ticket.not_found`, 409.
 */
export const GiveReasonResponseSchema = okOrError(
  z.object({
    ticketId: IdSchema,
    state: ReasonTicketStateSchema,
    scoredAs: z.enum(["honest", "silence"]).optional(),
    messageKey: z.string().min(1).optional(),
  }),
);

/** What a session log entry is about; the message is always a locale key with parameters. */
export const SessionLogKindSchema = z.enum([
  "session_started",
  "session_ended",
  "distraction",
  "reason_given",
  "nudge",
  "break_started",
  "break_ended",
  "silence",
  "pomodoro_finished",
  "all_pomodoros_finished",
  "finished_early",
  "stopped_with_reason",
]);

/**
 * `GET /sessions/:id/summary`: the distraction count (hard-signal tickets of the session), the
 * fault points of the session (read from rules by session id) and the session log, oldest first,
 * one entry per event. Refusal: 404 `monitor.session_not_found`.
 */
export const SessionSummaryResponseSchema = okOrError(
  z.object({
    sessionId: IdSchema,
    distractionCount: z.number().int().nonnegative(),
    faultPoints: z.number().int().nonnegative(),
    log: z.array(
      z.object({
        at: IsoDateTimeSchema,
        kind: SessionLogKindSchema,
        messageKey: z.string().min(1),
        params: z.record(z.string(), z.union([z.string(), z.number()])),
        /** Fault points of this event; set on `reason_given` and `silence` entries (ADR 0095). */
        faultPoints: z.number().int().nonnegative().optional(),
      }),
    ),
  }),
);
