/**
 * Paid evidence reads of a user over the daily token cap (MW-650). Refusing all of them would
 * leave a fault to become final, so a fault that is still open gets a bounded number.
 */
export interface EvidenceLimits {
  /** Reads over the cap for one open fault, for as long as the service runs. */
  readsOverCapPerFault: number;
}

export const DEFAULT_EVIDENCE_LIMITS: EvidenceLimits = { readsOverCapPerFault: 5 };

export function loadEvidenceLimits(
  env: Record<string, string | undefined> = process.env,
): EvidenceLimits {
  const n = Number(env.AI_EVIDENCE_READS_OVER_CAP);
  return {
    readsOverCapPerFault:
      Number.isInteger(n) && n > 0 ? n : DEFAULT_EVIDENCE_LIMITS.readsOverCapPerFault,
  };
}

export interface OverCapReadGateOptions {
  isOverCap: (userId: string) => Promise<boolean>;
  /** The newest faults of the user, as `rules` reports them. */
  faults: (userId: string) => Promise<readonly { id: string; type: string; status: string }[]>;
  limits: EvidenceLimits;
  warn?: (fields: Record<string, unknown>, message: string) => void;
}

/**
 * True when the model may be called for one more evidence file of the fault being answered. Under
 * the cap that is always so; over it that fault has to be an open fault of the user, of this type,
 * with reads left, and the read is taken from it. Fails closed without a fault id or when the
 * faults cannot be asked.
 */
export function createEvidenceReadGate(o: OverCapReadGateOptions) {
  const used = new Map<string, number>();
  return async (userId: string, faultType: string, faultId?: string): Promise<boolean> => {
    if (!(await o.isOverCap(userId))) return true;
    if (!faultId) return false;
    let faults;
    try {
      faults = await o.faults(userId);
    } catch (error) {
      o.warn?.(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "open faults not read",
      );
      return false;
    }
    const fault = faults.find((f) => f.id === faultId);
    if (!fault || fault.type !== faultType || fault.status === "final") return false;
    // No await from here on, so parallel requests cannot take the same read twice.
    const key = `${userId}:${fault.id}`;
    const taken = used.get(key) ?? 0;
    if (taken >= o.limits.readsOverCapPerFault) return false;
    used.set(key, taken + 1);
    return true;
  };
}
