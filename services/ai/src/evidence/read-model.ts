export const EVIDENCE_FAULT_TYPES = [
  "late_start",
  "no_face",
  "camera_off",
  "heartbeat_lost",
  "tab_away",
  "wake_late",
  "routine_missed",
  "bedtime_missed",
] as const;
export type EvidenceFaultType = (typeof EVIDENCE_FAULT_TYPES)[number];

export const EVIDENCE_KINDS = [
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
] as const;

/**
 * The facts a model proposes after reading one evidence file. This is the whole shape: there is
 * no outcome, no points and no verdict. `parseEvidenceFacts` copies only these fields, so a key
 * a model adds can never carry a decision. `rules` compares these facts and decides.
 */
export interface EvidenceFacts {
  kind: (typeof EVIDENCE_KINDS)[number];
  /** ISO date and time of the file, or the start of the period it shows. */
  startAt: string | null;
  endAt: string | null;
  /** The date and time exactly as written in the content. */
  timeText: string | null;
  /** `metadata` (capture time stored in the file) or `content` (read from the text or image). */
  timeSource: "metadata" | "content";
  /** Text read from the file; untrusted data. */
  text: string;
  /** Whether the content matches the work or the reason it should show. */
  contentMatches: boolean;
}

const isoOrNull = (v: unknown): string | null | undefined => {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string" || Number.isNaN(Date.parse(v))) return undefined;
  return new Date(v).toISOString();
};

/** Validates model output into facts; `null` when it is not a well-formed reading. */
export function parseEvidenceFacts(raw: unknown): EvidenceFacts | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const startAt = isoOrNull(r.startAt);
  const endAt = isoOrNull(r.endAt);
  if (
    !(EVIDENCE_KINDS as readonly unknown[]).includes(r.kind) ||
    startAt === undefined ||
    endAt === undefined ||
    (r.timeText !== null && r.timeText !== undefined && typeof r.timeText !== "string") ||
    (r.timeSource !== "metadata" && r.timeSource !== "content") ||
    typeof r.text !== "string" ||
    typeof r.contentMatches !== "boolean"
  )
    return null;
  return {
    kind: r.kind as EvidenceFacts["kind"],
    startAt,
    endAt,
    timeText: typeof r.timeText === "string" ? r.timeText : null,
    timeSource: r.timeSource,
    text: r.text,
    contentMatches: r.contentMatches,
  };
}

export interface EvidenceReadInput {
  /** Whose file it is: their own key and model read it. */
  userId: string;
  /** Raw file bytes. The caller wipes them right after reading; never copy or keep them. */
  file: Buffer;
  mimeType: string;
  faultType: EvidenceFaultType;
  /** Takes the tokens of a call the provider answered, even when the reading then fails. */
  onUsage?: (tokens: number) => void;
}

/** The user has no key that can read files: none, refused, or without a model that reads them. */
export class EvidenceKeyUnusableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "EvidenceKeyUnusableError";
  }
}

/** Port for the vision-capable model of the user; it proposes facts and nothing else. */
export interface EvidenceReadModel {
  /** Unvalidated output; the service validates it. `null` means nothing was readable. */
  read(input: EvidenceReadInput): Promise<unknown>;
}

/**
 * Deterministic fake for tests and the demo: a JSON body is returned as the model output, anything
 * else is unreadable. The deployed service uses `ProviderEvidenceReadModel`.
 */
export class FakeEvidenceReadModel implements EvidenceReadModel {
  async read(input: EvidenceReadInput): Promise<unknown> {
    try {
      return JSON.parse(input.file.toString("utf8"));
    } catch {
      return null;
    }
  }
}
