import {
  EvidenceKeyUnusableError,
  parseEvidenceFacts,
  type EvidenceFacts,
  type EvidenceFaultType,
  type EvidenceReadModel,
} from "./read-model";

type EvidenceReadErrorCode =
  | "consent_required"
  | "consent_unchecked"
  | "empty_file"
  | "key_unusable"
  | "reading_failed"
  | "reading_timeout"
  | "token_cap";

/** Why a model call failed; `rules` tells the user this instead of blaming the file. */
function failureCode(error: unknown): EvidenceReadErrorCode {
  if (error instanceof EvidenceKeyUnusableError) return "key_unusable";
  // `AbortSignal.timeout` rejects with this name.
  if (error instanceof Error && error.name === "TimeoutError") return "reading_timeout";
  return "reading_failed";
}

export class EvidenceReadError extends Error {
  constructor(readonly code: EvidenceReadErrorCode) {
    super(code);
  }
}

/** What reading returns: facts as a proposal (null when unreadable), never an outcome. */
export interface EvidenceReadResult {
  proposal: true;
  facts: EvidenceFacts | null;
}

export interface EvidenceReadServiceOptions {
  model: EvidenceReadModel;
  /** Whether the user gave the `evidence` consent; throws when that cannot be told. */
  hasConsent: (userId: string) => Promise<boolean>;
  /** Whether one more file of the answered fault may go to the model (the daily token cap). */
  mayRead?: (userId: string, faultType: EvidenceFaultType, faultId?: string) => Promise<boolean>;
  /** Counts the tokens of a reading towards the user's day. */
  recordUsage?: (userId: string, tokens: number) => Promise<void>;
  /** File-free diagnostics only. */
  warn?: (fields: Record<string, unknown>, message: string) => void;
}

export class EvidenceReadService {
  constructor(private readonly o: EvidenceReadServiceOptions) {}

  /**
   * Reads one evidence file with the user's model. Only with the `evidence` consent, only for this
   * reading; the bytes are wiped in every outcome and never logged or stored. The output is parsed
   * against the facts schema, so fields such as an outcome are dropped; `rules` decides.
   */
  async read(
    userId: string,
    file: Buffer,
    mimeType: string,
    faultType: EvidenceFaultType,
    faultId?: string,
  ): Promise<EvidenceReadResult> {
    try {
      if (file.length === 0) throw new EvidenceReadError("empty_file");
      const granted = await this.o.hasConsent(userId).catch(() => {
        throw new EvidenceReadError("consent_unchecked");
      });
      if (!granted) throw new EvidenceReadError("consent_required");
      if (this.o.mayRead && !(await this.o.mayRead(userId, faultType, faultId)))
        throw new EvidenceReadError("token_cap");
      let raw: unknown;
      let tokens = 0;
      try {
        raw = await this.o.model.read({
          userId,
          file,
          mimeType,
          faultType,
          onUsage: (used) => (tokens += used),
        });
      } catch (error) {
        // The error text could carry file content; log only the code.
        const code = failureCode(error);
        this.o.warn?.({ faultType, code }, "evidence reading failed");
        // A call that answered with nothing still used tokens.
        if (tokens > 0) await this.o.recordUsage?.(userId, tokens);
        throw new EvidenceReadError(code);
      }
      await this.o.recordUsage?.(userId, tokens);
      return { proposal: true, facts: parseEvidenceFacts(raw) };
    } finally {
      file.fill(0);
    }
  }
}
