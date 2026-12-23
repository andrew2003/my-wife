import type { IncidentSchema } from "@my-wife/contracts";

export type Incident = ReturnType<typeof IncidentSchema.parse>;

/** One admin action: who, what, before and after, when. Holds no personal content. */
export type AuditEntry = {
  id: string;
  actorId: string;
  action: string;
  targetId: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  at: string;
};

/**
 * The audit entry of an admin change. A store commits the change and `entry` in one transaction;
 * a store without transactions calls `write` first, so a failed write leaves nothing changed.
 */
export type AuditWrite = { entry: AuditEntry; write: () => Promise<void> };

/** Incidents and the admin audit log; `drizzle-store.ts` persists them. */
export interface IncidentStore {
  save(incident: Incident, audit: AuditEntry): Promise<void>;
  find(id: string): Promise<Incident | undefined>;
  list(): Promise<Incident[]>;
  /** Appends an audit entry that belongs to no incident (allowlist, sender map, feature flags). */
  addAudit(entry: AuditEntry): Promise<void>;
  listAudit(): Promise<AuditEntry[]>;
  /** Deletes the entries written before `before`; returns how many. */
  pruneAudit(before: Date): Promise<number>;
}

export function createIncidentStore(): IncidentStore {
  const incidents = new Map<string, Incident>();
  const audit: AuditEntry[] = [];
  return {
    async save(incident, entry) {
      incidents.set(incident.id, { ...incident });
      audit.push(entry);
    },
    async find(id) {
      const i = incidents.get(id);
      return i && { ...i };
    },
    async list() {
      return [...incidents.values()].map((i) => ({ ...i }));
    },
    async addAudit(entry) {
      audit.push(entry);
    },
    async listAudit() {
      return [...audit];
    },
    async pruneAudit(before) {
      const kept = audit.filter((e) => Date.parse(e.at) >= before.getTime());
      return audit.splice(0, audit.length, ...kept).length - kept.length;
    },
  };
}

/** Whether a user is in the incident's scope. */
export function incidentCoversUser(incident: Incident, userId: string): boolean {
  return incident.scope === "all" || incident.scope.includes(userId);
}
