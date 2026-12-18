import { z } from "zod";

export const HardSignalSchema = z.enum([
  "heartbeat_lost",
  "camera_off",
  "no_face",
  "tab_away",
]);
export const RoutineFaultTypeSchema = z.enum(["wake_late", "bedtime_missed", "routine_missed"]);
/** A monitored block started and no session ran after the grace period. */
export const BlockFaultTypeSchema = z.enum(["late_start"]);
/** Only hard signals produce fault types; soft signals never do. */
export const FaultTypeSchema = z.enum([
  ...HardSignalSchema.options,
  ...BlockFaultTypeSchema.options,
  ...RoutineFaultTypeSchema.options,
]);
export type FaultType = z.infer<typeof FaultTypeSchema>;

/** Kinds of evidence a fault may be answered with; each fault type accepts some (spec 12). */
export const EvidenceKindSchema = z.enum([
  "calendar",
  "message",
  "workplace_letter",
  "call_log",
  "document",
  "device_error",
  "outage_notice",
  "work_app",
  "original_photo",
  "medical_note",
  "ticket",
  "proof_of_time",
  "night_schedule",
]);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

export const FaultReasonKindSchema = z.enum(["none", "honest", "quota_exceeded"]);
/** Four states of one fault card (docs/spec/12-rules.md, "Fault life cycle"). */
export const FaultStatusSchema = z.enum(["pending_reason", "recorded", "under_review", "final"]);
export type FaultStatus = z.infer<typeof FaultStatusSchema>;

/** How a `final` fault ended. `kept` also covers a deadline that passed with the points it had. */
export const FaultOutcomeSchema = z.enum(["accepted", "partly_accepted", "kept", "waived_system"]);
export type FaultOutcome = z.infer<typeof FaultOutcomeSchema>;

export const WaiverCauseSchema = z.enum([
  "admin_incident",
  "heartbeat_gap_outage",
  "misread",
  "special_mode",
]);

export const PenaltySourceSchema = z.enum(["overspend", "monitoring", "routine", "withdrawal"]);
export const PenaltyStatusSchema = z.enum(["suspended", "due", "paid"]);
export type PenaltyStatus = z.infer<typeof PenaltyStatusSchema>;

export const TrialStateSchema = z.enum(["off", "active", "final_appeal", "settled"]);

export const NeedOverspendModeSchema = z.enum(["warn_only", "penalize"]);
export const RuleChangeDirectionSchema = z.enum(["tightening", "loosening"]);
