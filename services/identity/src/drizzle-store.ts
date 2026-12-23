import { and, asc, count, eq, getTableColumns, lt, sql, type AnyColumn } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  IdentityStore,
  AllowlistEntryRecord,
  SessionRecord,
  SettingAuditRecord,
  SecretRecord,
  UserRecord,
} from "./store";
import type { ConsentAuditRecord, ConsentRecord, ConsentStore } from "./consents";
import type { SenderMapStore } from "./sender-map";
import type { AuditEntry, Incident, IncidentStore } from "./incidents";
import type { FeatureFlag, FeatureFlagStore } from "./feature-flags";
import {
  adminAudit,
  allowlist,
  consentAudit,
  consents,
  featureFlags,
  incidents,
  onboardingSteps,
  secrets,
  senderMap,
  sessions,
  settingAudit,
  userSettings,
  users,
} from "./schema";

/**
 * The driver already parses `jsonb`. Drizzle would parse a string value a second time, turning
 * the text "123" into a number, so the value is read without the column's decoder.
 */
const asStored = (column: AnyColumn) => sql<unknown>`${column}`;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const date = (s: string | null): Date | null => (s ? new Date(s) : null);

const toUser = (r: typeof users.$inferSelect): UserRecord => ({
  ...r,
  locale: r.locale as UserRecord["locale"],
  lastSeenAt: iso(r.lastSeenAt),
  activatedEventAt: iso(r.activatedEventAt),
  allowedEventAt: iso(r.allowedEventAt),
});

const toUserRow = (u: UserRecord) => ({
  ...u,
  lastSeenAt: date(u.lastSeenAt),
  activatedEventAt: date(u.activatedEventAt),
  allowedEventAt: date(u.allowedEventAt ?? null),
});

const toAllowlistEntry = (r: typeof allowlist.$inferSelect): AllowlistEntryRecord => ({
  ...r,
  addedAt: r.addedAt.toISOString(),
});

const toSession = (r: typeof sessions.$inferSelect): SessionRecord => ({
  ...r,
  createdAt: r.createdAt.toISOString(),
  expiresAt: r.expiresAt.toISOString(),
  revokedAt: iso(r.revokedAt),
});

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

async function confine(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql.raw("SET LOCAL ROLE identity_app"));
  await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
}

/**
 * Tables with a `user_id` are reached through this: the transaction drops to the
 * non-bypassing `identity_app` role and sets `app.user_id`, so row-level security
 * confines every statement to that user (spec 40 section 5).
 */
const scopedTo =
  (rootDb: NodePgDatabase) =>
  <T>(userId: string, fn: (db: Tx) => Promise<T>): Promise<T> =>
    rootDb.transaction(async (tx) => {
      await confine(tx, userId);
      return fn(tx);
    });

const auditRow = (e: AuditEntry) => ({ ...e, at: new Date(e.at) });

/** PostgreSQL implementation over the `identity` schema (SQL in `drizzle/`). */
export function createDrizzleStore(rootDb: NodePgDatabase): IdentityStore {
  const scoped = scopedTo(rootDb);
  const db = rootDb;
  return {
    async listUsersByState(state) {
      return (await db.select().from(users).where(eq(users.state, state))).map(toUser);
    },
    async eraseUserData(userId, anonymisedEmail) {
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) return;
      await scoped(userId, async (tx) => {
        await tx.delete(secrets).where(eq(secrets.userId, userId));
        await tx.delete(onboardingSteps).where(eq(onboardingSteps.userId, userId));
        await tx.delete(userSettings).where(eq(userSettings.userId, userId));
        await tx.delete(settingAudit).where(eq(settingAudit.userId, userId));
      });
      await db.transaction(async (tx) => {
        await tx.delete(sessions).where(eq(sessions.userId, userId));
        await tx
          .update(users)
          .set({ email: anonymisedEmail, lastSeenAt: null })
          .where(eq(users.id, userId));
      });
    },
    async saveSecret(r: SecretRecord) {
      const row = { ...r, updatedAt: new Date(r.updatedAt) };
      await scoped(r.userId, (tx) =>
        tx
          .insert(secrets)
          .values(row)
          .onConflictDoUpdate({
            target: [secrets.userId, secrets.kind],
            set: { keyId: row.keyId, payload: row.payload, updatedAt: row.updatedAt },
          }),
      );
    },
    async findSecret(userId, kind) {
      const [r] = await scoped(userId, (tx) =>
        tx
          .select()
          .from(secrets)
          .where(and(eq(secrets.userId, userId), eq(secrets.kind, kind))),
      );
      return r && { ...r, updatedAt: r.updatedAt.toISOString() };
    },
    async listSecrets(userId) {
      const rows = await scoped(userId, (tx) =>
        tx.select().from(secrets).where(eq(secrets.userId, userId)),
      );
      return rows.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() }));
    },
    async deleteSecret(userId, kind) {
      await scoped(userId, (tx) =>
        tx.delete(secrets).where(and(eq(secrets.userId, userId), eq(secrets.kind, kind))),
      );
    },
    async findOnboardingStep(userId, step) {
      const [r] = await scoped(userId, (tx) =>
        tx
          .select()
          .from(onboardingSteps)
          .where(and(eq(onboardingSteps.userId, userId), eq(onboardingSteps.step, step))),
      );
      return r && { ...r, completedAt: r.completedAt.toISOString(), eventAt: iso(r.eventAt) };
    },
    async listOnboardingSteps(userId) {
      const rows = await scoped(userId, (tx) =>
        tx.select().from(onboardingSteps).where(eq(onboardingSteps.userId, userId)),
      );
      return rows.map((r) => ({
        ...r,
        completedAt: r.completedAt.toISOString(),
        eventAt: iso(r.eventAt),
      }));
    },
    async saveOnboardingStep(rec) {
      const row = { ...rec, completedAt: new Date(rec.completedAt), eventAt: date(rec.eventAt) };
      await scoped(rec.userId, (tx) =>
        tx
          .insert(onboardingSteps)
          .values(row)
          .onConflictDoUpdate({
            target: [onboardingSteps.userId, onboardingSteps.step],
            set: { eventAt: row.eventAt },
          }),
      );
    },
    async getSettingOverrides(userId) {
      const rows = await scoped(userId, (tx) =>
        tx
          .select({ key: userSettings.key, value: asStored(userSettings.value) })
          .from(userSettings)
          .where(eq(userSettings.userId, userId)),
      );
      return Object.fromEntries(rows.map((r) => [r.key, r.value]));
    },
    async saveSetting(userId, key, value, entry) {
      await this.saveSettings(userId, [{ key, value, audit: entry }]);
    },
    async saveSettings(userId, changes) {
      await scoped(userId, async (tx) => {
        for (const { key, value, audit } of changes) {
          const updatedAt = new Date(audit.at);
          await tx
            .insert(userSettings)
            .values({ userId, key, value, updatedAt })
            .onConflictDoUpdate({
              target: [userSettings.userId, userSettings.key],
              set: { value, updatedAt },
            });
          await tx.insert(settingAudit).values({ ...audit, at: updatedAt });
        }
      });
    },
    async listSettingAudit(userId) {
      const rows = await scoped(userId, (tx) =>
        tx
          .select({
            ...getTableColumns(settingAudit),
            before: asStored(settingAudit.before),
            after: asStored(settingAudit.after),
          })
          .from(settingAudit)
          .where(eq(settingAudit.userId, userId))
          // The id makes entries of the same instant come back in the same order every time.
          .orderBy(asc(settingAudit.at), asc(settingAudit.id)),
      );
      return rows.map((r): SettingAuditRecord => ({ ...r, at: r.at.toISOString() }));
    },
    async pruneSettingAudit(userId, before) {
      const rows = await scoped(userId, (tx) =>
        tx
          .delete(settingAudit)
          .where(and(eq(settingAudit.userId, userId), lt(settingAudit.at, before)))
          .returning({ id: settingAudit.id }),
      );
      return rows.length;
    },
    async findUserByEmail(email) {
      const [r] = await db.select().from(users).where(eq(users.email, email));
      return r && toUser(r);
    },
    async findUserById(id) {
      const [r] = await db.select().from(users).where(eq(users.id, id));
      return r && toUser(r);
    },
    async countUsers() {
      const [r] = await db.select({ n: count() }).from(users);
      return r?.n ?? 0;
    },
    async insertUser(user) {
      const rows = await db
        .insert(users)
        .values(toUserRow(user))
        .onConflictDoNothing()
        .returning({ id: users.id });
      return rows.length > 0;
    },
    async saveUser(user) {
      const row = toUserRow(user);
      await db.insert(users).values(row).onConflictDoUpdate({ target: users.id, set: row });
    },
    async findAllowlistEntry(email) {
      const [r] = await db.select().from(allowlist).where(eq(allowlist.email, email));
      return r && toAllowlistEntry(r);
    },
    async listAllowlist() {
      return (await db.select().from(allowlist).orderBy(asc(allowlist.addedAt))).map(
        toAllowlistEntry,
      );
    },
    async countAllowlist() {
      const [r] = await db.select({ n: count() }).from(allowlist);
      return r?.n ?? 0;
    },
    async insertAllowlistEntry(entry, change) {
      return db.transaction(async (tx) => {
        const rows = await tx
          .insert(allowlist)
          .values({ ...entry, addedAt: new Date(entry.addedAt) })
          .onConflictDoNothing()
          .returning({ email: allowlist.email });
        if (rows.length > 0 && change) await tx.insert(adminAudit).values(auditRow(change.entry));
        return rows.length > 0;
      });
    },
    async deleteAllowlistEntry(email, change) {
      return db.transaction(async (tx) => {
        const rows = await tx
          .delete(allowlist)
          .where(eq(allowlist.email, email))
          .returning({ email: allowlist.email });
        if (rows.length > 0 && change) await tx.insert(adminAudit).values(auditRow(change.entry));
        return rows.length > 0;
      });
    },
    async saveSession(s) {
      await db.insert(sessions).values({
        ...s,
        createdAt: new Date(s.createdAt),
        expiresAt: new Date(s.expiresAt),
        revokedAt: date(s.revokedAt),
      });
    },
    async findSession(id) {
      const [r] = await db.select().from(sessions).where(eq(sessions.id, id));
      return r && toSession(r);
    },
    async listSessions(userId) {
      return (await db.select().from(sessions).where(eq(sessions.userId, userId))).map(toSession);
    },
    async revokeSession(id, at) {
      await db
        .update(sessions)
        .set({ revokedAt: new Date(at) })
        .where(eq(sessions.id, id));
    },
  };
}

const toConsent = (r: typeof consents.$inferSelect): ConsentRecord => ({
  ...r,
  kind: r.kind as ConsentRecord["kind"],
  grantedAt: r.grantedAt.toISOString(),
  revokedAt: iso(r.revokedAt),
});

/** Consents and their audit trail; a change and its audit entry commit together. */
export function createDrizzleConsentStore(rootDb: NodePgDatabase): ConsentStore {
  const scoped = scopedTo(rootDb);
  return {
    async find(userId, kind) {
      const [r] = await scoped(userId, (tx) =>
        tx
          .select()
          .from(consents)
          .where(and(eq(consents.userId, userId), eq(consents.kind, kind))),
      );
      return r && toConsent(r);
    },
    async save(record, entry) {
      const row = {
        ...record,
        grantedAt: new Date(record.grantedAt),
        revokedAt: date(record.revokedAt),
      };
      await scoped(record.userId, async (tx) => {
        await tx
          .insert(consents)
          .values(row)
          .onConflictDoUpdate({
            target: [consents.userId, consents.kind],
            set: {
              textVersion: row.textVersion,
              grantedAt: row.grantedAt,
              revokedAt: row.revokedAt,
            },
          });
        await tx.insert(consentAudit).values({ ...entry, at: new Date(entry.at) });
      });
    },
    async list(userId) {
      const rows = await scoped(userId, (tx) =>
        tx
          .select()
          .from(consents)
          .where(eq(consents.userId, userId))
          .orderBy(asc(consents.grantedAt), asc(consents.kind)),
      );
      return rows.map(toConsent);
    },
    async listAudit(userId) {
      const rows = await scoped(userId, (tx) =>
        tx
          .select()
          .from(consentAudit)
          .where(eq(consentAudit.userId, userId))
          .orderBy(asc(consentAudit.seq)),
      );
      return rows.map((r): ConsentAuditRecord => ({
        id: r.id,
        userId: r.userId,
        kind: r.kind as ConsentAuditRecord["kind"],
        action: r.action as ConsentAuditRecord["action"],
        textVersion: r.textVersion,
        at: r.at.toISOString(),
      }));
    },
    async deleteAll(userId) {
      await scoped(userId, async (tx) => {
        await tx.delete(consents).where(eq(consents.userId, userId));
        await tx.delete(consentAudit).where(eq(consentAudit.userId, userId));
      });
    },
  };
}

/** The global sender map; a removed entry is deleted, so it cannot come back. */
export function createDrizzleSenderMapStore(db: NodePgDatabase): SenderMapStore {
  return {
    async find(senderKey) {
      const [r] = await db.select().from(senderMap).where(eq(senderMap.senderKey, senderKey));
      return r;
    },
    async save(entry, change) {
      await db.transaction(async (tx) => {
        await tx
          .insert(senderMap)
          .values(entry)
          .onConflictDoUpdate({
            target: senderMap.senderKey,
            set: { senderAddress: entry.senderAddress, dkimDomain: entry.dkimDomain },
          });
        if (change) await tx.insert(adminAudit).values(auditRow(change.entry));
      });
    },
    async remove(senderKey, change) {
      await db.transaction(async (tx) => {
        await tx.delete(senderMap).where(eq(senderMap.senderKey, senderKey));
        if (change) await tx.insert(adminAudit).values(auditRow(change.entry));
      });
    },
    async list() {
      return db.select().from(senderMap).orderBy(asc(senderMap.senderKey));
    },
  };
}

/** Incidents and the admin audit log; an incident and its audit entry commit together. */
export function createDrizzleIncidentStore(db: NodePgDatabase): IncidentStore {
  const columns = { ...getTableColumns(incidents), scope: asStored(incidents.scope) };
  const toIncident = (r: Omit<typeof incidents.$inferSelect, "seq">): Incident => ({
    id: r.id,
    state: r.state as Incident["state"],
    startsAt: r.startsAt.toISOString(),
    endsAt: iso(r.endsAt),
    scope: r.scope as Incident["scope"],
    reason: r.reason,
  });
  return {
    async save(incident, entry) {
      const row = {
        ...incident,
        startsAt: new Date(incident.startsAt),
        endsAt: date(incident.endsAt),
      };
      await db.transaction(async (tx) => {
        await tx.insert(incidents).values(row).onConflictDoUpdate({
          target: incidents.id,
          set: row,
        });
        await tx.insert(adminAudit).values(auditRow(entry));
      });
    },
    async find(id) {
      const [r] = await db.select(columns).from(incidents).where(eq(incidents.id, id));
      return r && toIncident(r);
    },
    async list() {
      return (await db.select(columns).from(incidents).orderBy(asc(incidents.seq))).map(toIncident);
    },
    async addAudit(entry) {
      await db.insert(adminAudit).values(auditRow(entry));
    },
    async listAudit() {
      const rows = await db.select().from(adminAudit).orderBy(asc(adminAudit.seq));
      return rows.map((r): AuditEntry => ({
        id: r.id,
        actorId: r.actorId,
        action: r.action,
        targetId: r.targetId,
        before: r.before,
        after: r.after,
        at: r.at.toISOString(),
      }));
    },
    async pruneAudit(before) {
      const rows = await db
        .delete(adminAudit)
        .where(lt(adminAudit.at, before))
        .returning({ id: adminAudit.id });
      return rows.length;
    },
  };
}

/** Per-user feature switches, confined to their user by row-level security. */
export function createDrizzleFeatureFlagStore(rootDb: NodePgDatabase): FeatureFlagStore {
  const scoped = scopedTo(rootDb);
  return {
    async get(userId, flag) {
      const [r] = await scoped(userId, (tx) =>
        tx
          .select()
          .from(featureFlags)
          .where(and(eq(featureFlags.userId, userId), eq(featureFlags.flag, flag))),
      );
      return r?.enabled;
    },
    async set(userId, flag, enabled, change) {
      await rootDb.transaction(async (tx) => {
        // The audit log is a platform table: written before the transaction drops to the user.
        if (change) await tx.insert(adminAudit).values(auditRow(change.entry));
        await confine(tx, userId);
        await tx
          .insert(featureFlags)
          .values({ userId, flag, enabled })
          .onConflictDoUpdate({
            target: [featureFlags.userId, featureFlags.flag],
            set: { enabled },
          });
      });
    },
    async list(userId) {
      const rows = await scoped(userId, (tx) =>
        tx.select().from(featureFlags).where(eq(featureFlags.userId, userId)),
      );
      return Object.fromEntries(rows.map((r) => [r.flag as FeatureFlag, r.enabled]));
    },
  };
}

/** Everything a deployed `identity` service keeps in PostgreSQL, as `createApp` dependencies. */
export function createPersistentStores(db: NodePgDatabase) {
  return {
    store: createDrizzleStore(db),
    consentStore: createDrizzleConsentStore(db),
    senderMapStore: createDrizzleSenderMapStore(db),
    incidentStore: createDrizzleIncidentStore(db),
    featureFlagStore: createDrizzleFeatureFlagStore(db),
  };
}
