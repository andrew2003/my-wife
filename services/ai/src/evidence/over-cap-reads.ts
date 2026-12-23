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
 * True when the model may be called for one more evidence file of this fault type. Under the cap
 * that is always so; over it only an open fault of that type with reads left allows it, and the
 * read is taken from that fault. Fails closed when the faults cannot be asked.
 */
export function createEvidenceReadGate(o: OverCapReadGateOptions) {
  const used = new Map<string, number>();
  return async (userId: string, faultType: string): Promise<boolean> => {
    if (!(await o.isOverCap(userId))) return true;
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
    // No await from here on, so parallel requests cannot take the same read twice.
    for (const fault of faults) {
      if (fault.type !== faultType || fault.status === "final") continue;
      const key = `${userId}:${fault.id}`;
      const taken = used.get(key) ?? 0;
      if (taken >= o.limits.readsOverCapPerFault) continue;
      used.set(key, taken + 1);
      return true;
    }
    return false;
  };
}
