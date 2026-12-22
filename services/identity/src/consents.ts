import { REQUIRED_CONSENTS, type ConsentKind, type SupervisionLevel } from "@my-wife/contracts";

export type ConsentRecord = {
  userId: string;
  kind: ConsentKind;
  textVersion: number;
  grantedAt: string;
  revokedAt: string | null;
};

export type ConsentAuditRecord = {
  id: string;
  userId: string;
  kind: ConsentKind;
  action: "granted" | "revoked";
  textVersion: number;
  at: string;
};

/** Port: `createDrizzleConsentStore` is the persistent implementation. */
export interface ConsentStore {
  find(userId: string, kind: ConsentKind): Promise<ConsentRecord | undefined>;
  save(record: ConsentRecord, audit: ConsentAuditRecord): Promise<void>;
  list(userId: string): Promise<ConsentRecord[]>;
  listAudit(userId: string): Promise<ConsentAuditRecord[]>;
  /** Account deletion: removes the user's consents and their audit trail. */
  deleteAll(userId: string): Promise<void>;
}

export function createConsentStore(): ConsentStore {
  const records = new Map<string, ConsentRecord>();
  const audit: ConsentAuditRecord[] = [];
  return {
    async find(userId, kind) {
      return records.get(`${userId}:${kind}`);
    },
    async save(record, entry) {
      records.set(`${record.userId}:${record.kind}`, record);
      audit.push(entry);
    },
    async list(userId) {
      return [...records.values()].filter((r) => r.userId === userId);
    },
    async listAudit(userId) {
      return audit.filter((a) => a.userId === userId);
    },
    async deleteAll(userId) {
      for (const [k, r] of records) if (r.userId === userId) records.delete(k);
      for (let i = audit.length - 1; i >= 0; i--)
        if (audit[i]?.userId === userId) audit.splice(i, 1);
    },
  };
}

export type ConsentStatus =
  | { granted: true; textVersion: number }
  | {
      granted: false;
      reason: "never_granted" | "revoked" | "text_outdated";
      requiredTextVersion: number;
    };

/**
 * Text version a consent must have been given under; 1 for a kind not listed. Raise it with the
 * wording in the web locale files, and in `consentTextVersion` of the web.
 * `evidence` 2: the text says that uploaded files are sent to the user's AI provider (Q-0038).
 */
export const CONSENT_TEXT_VERSIONS: Partial<Record<ConsentKind, number>> = { evidence: 2 };

/** Pure: a consent counts only when granted, not revoked, and for the current text version. */
export function evaluateConsent(
  record: ConsentRecord | undefined,
  requiredTextVersion: number,
): ConsentStatus {
  if (!record) return { granted: false, reason: "never_granted", requiredTextVersion };
  if (record.revokedAt) return { granted: false, reason: "revoked", requiredTextVersion };
  if (record.textVersion < requiredTextVersion)
    return { granted: false, reason: "text_outdated", requiredTextVersion };
  return { granted: true, textVersion: record.textVersion };
}

/** Without the camera consent a camera-based level drops to `no_camera`. */
export function effectiveSupervisionLevel(
  requested: SupervisionLevel,
  cameraGranted: boolean,
): SupervisionLevel {
  if (cameraGranted) return requested;
  return requested === "full" || requested === "graduated" ? "no_camera" : requested;
}

export function isRequiredConsent(kind: ConsentKind): boolean {
  return (REQUIRED_CONSENTS as readonly ConsentKind[]).includes(kind);
}

/** Moments at which a consent is asked: the first evidence upload and raising wake-up to commit. */
export const CONSENT_TRIGGERS = {
  evidence_upload: "evidence",
  wake_up_commit: "wake_photo",
} as const satisfies Record<string, ConsentKind>;

export type ConsentTrigger = keyof typeof CONSENT_TRIGGERS;
