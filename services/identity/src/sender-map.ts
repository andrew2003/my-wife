import type { AuditWrite } from "./incidents";

/** One bank sender and the DKIM domain its mail must be signed with (spec 50 section 2). */
export type SenderMapEntry = {
  senderKey: string;
  senderAddress: string;
  dkimDomain: string;
};

/**
 * The global sender map curated by admins. A deployed service keeps it in PostgreSQL
 * (`drizzle-store.ts`); the in-memory version below serves tests and the dev runner.
 */
export interface SenderMapStore {
  find(senderKey: string): Promise<SenderMapEntry | undefined>;
  save(entry: SenderMapEntry, audit?: AuditWrite): Promise<void>;
  remove(senderKey: string, audit?: AuditWrite): Promise<void>;
  list(): Promise<SenderMapEntry[]>;
}

export function createSenderMapStore(): SenderMapStore {
  const entries = new Map<string, SenderMapEntry>();
  return {
    async find(key) {
      const e = entries.get(key);
      return e && { ...e };
    },
    async save(entry, change) {
      await change?.write();
      entries.set(entry.senderKey, { ...entry });
    },
    async remove(key, change) {
      await change?.write();
      entries.delete(key);
    },
    async list() {
      return [...entries.values()].map((e) => ({ ...e }));
    },
  };
}
