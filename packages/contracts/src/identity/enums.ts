import { z } from "zod";

export const AccountStateSchema = z.enum([
  "allowed",
  "onboarding",
  "active",
  "closing",
  "closed",
  "suspended",
]);
export const RoleSchema = z.enum(["user", "admin"]);
export const IncidentStateSchema = z.enum(["declared", "active", "ended", "cancelled"]);
export const FeatureFlagSchema = z.enum(["camera_supervision", "wake_photo", "sync", "email_ingest"]);
export const StarterPackSchema = z.enum(["student", "regular_worker", "freelancer"]);
export const OnboardingStepSchema = z.enum([
  "tour",
  "demo_account",
  "connect_channel",
  "llm_key",
  "time_zone",
  "receipt_email_commitment",
  "bank_accounts",
  "forwarding_confirmation",
  "mail_forwarding",
  "notifications_camera_install",
  "do_not_disturb",
  "qa_templates",
  "sign_contract",
]);
/** How one first-time setup item stands. */
export const SetupItemStatusSchema = z.enum(["done", "skipped", "pending"]);
export const SettingScopeSchema = z.enum(["user", "admin"]);
export const SettingOwnerSchema = z.enum([
  "identity",
  "budget",
  "ingest",
  "rules",
  "schedule",
  "monitor",
  "ai",
  "notify",
  "sync",
  "web",
  "admin",
]);
