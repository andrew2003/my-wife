import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";

const identity = serviceSchema("identity");

export const userState = identity.enum("user_state", [
  "allowed",
  "onboarding",
  "active",
  "closing",
  "closed",
  "suspended",
]);
export const userRole = identity.enum("user_role", ["user", "admin"]);

export const users = identity.table(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    state: userState("state").notNull(),
    role: userRole("role").notNull(),
    locale: text("locale").notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    activatedEventAt: timestamp("activated_event_at", { withTimezone: true }),
    allowedEventAt: timestamp("allowed_event_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("users_email_idx").on(t.email)],
);

export const allowlist = identity.table("allowlist", {
  email: text("email").primaryKey(),
  addedBy: text("added_by").notNull(),
  addedAt: timestamp("added_at", { withTimezone: true }).notNull(),
});

/** Global bank sender to DKIM domain map, curated by admins. */
export const senderMap = identity.table("sender_map", {
  senderKey: text("sender_key").primaryKey(),
  senderAddress: text("sender_address").notNull(),
  dkimDomain: text("dkim_domain").notNull(),
});

export const sessions = identity.table(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const userSettings = identity.table(
  "user_settings",
  {
    userId: text("user_id").notNull(),
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

export const settingAudit = identity.table(
  "setting_audit",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    actorId: text("actor_id").notNull(),
    key: text("key").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    at: timestamp("at", { withTimezone: true }).notNull(),
  },
  (t) => [index("setting_audit_user_idx").on(t.userId, t.at)],
);

export const onboardingSteps = identity.table(
  "onboarding_steps",
  {
    userId: text("user_id").notNull(),
    step: text("step").notNull(),
    skipped: boolean("skipped").notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }).notNull(),
    eventAt: timestamp("event_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.step] })],
);

/** Ciphertext only (AES-256-GCM); `key_id` names the master key for rotation. */
export const secrets = identity.table(
  "secrets",
  {
    userId: text("user_id").notNull(),
    kind: text("kind").notNull(),
    keyId: text("key_id").notNull(),
    payload: text("payload").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind] })],
);

export const consents = identity.table(
  "consents",
  {
    userId: text("user_id").notNull(),
    kind: text("kind").notNull(),
    textVersion: integer("text_version").notNull(),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind] })],
);

export const consentAudit = identity.table(
  "consent_audit",
  {
    id: text("id").primaryKey(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
    userId: text("user_id").notNull(),
    kind: text("kind").notNull(),
    action: text("action").notNull(),
    textVersion: integer("text_version").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
  },
  (t) => [index("consent_audit_user_idx").on(t.userId, t.seq)],
);

/** One admin action (spec 50 section 4); append-only, `seq` keeps the order of writing. */
export const adminAudit = identity.table("admin_audit", {
  id: text("id").primaryKey(),
  seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  targetId: text("target_id").notNull(),
  before: jsonb("before").$type<Record<string, unknown>>(),
  after: jsonb("after").$type<Record<string, unknown>>(),
  at: timestamp("at", { withTimezone: true }).notNull(),
});

export const incidents = identity.table("incidents", {
  id: text("id").primaryKey(),
  seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  state: text("state").notNull(),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  endsAt: timestamp("ends_at", { withTimezone: true }),
  /** `"all"` or a list of user ids. */
  scope: jsonb("scope").notNull(),
  reason: text("reason").notNull(),
});

export const featureFlags = identity.table(
  "feature_flags",
  {
    userId: text("user_id").notNull(),
    flag: text("flag").notNull(),
    enabled: boolean("enabled").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.flag] })],
);
