/**
 * Reads an evidence file through `ai` (`POST /evidence/read`), which sends it to the user's own
 * model under the `evidence` consent. The answer is a proposal of facts; `evidence.ts` checks the
 * time and `reviewEvidence` decides. Any failure refuses the file and leaves the fault untouched;
 * why it was not read is passed on, so only a file that was read is ever called unreadable. The
 * file and the answer are never logged.
 */
import { EvidenceKindSchema } from "@my-wife/contracts";
import { fetchWithPolicy, type FetchPolicy } from "@my-wife/service-kit";
import {
  EvidenceNotPermittedError,
  EvidenceNotReadError,
  WEB_PROXY_TIMEOUT_MS,
  type EvidenceReader,
  type ExtractedEvidence,
} from "./evidence";

/**
 * Longest one read may take. It equals the web proxy limit, so the limit for the whole answer
 * (`EVIDENCE_READ_BUDGET_MS`, always below it) ends first and a slow read is reported as such.
 */
export const EVIDENCE_READ_TIMEOUT_MS = WEB_PROXY_TIMEOUT_MS;

const textOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

/** The refusals of `ai` the user can act on; any other failure is just a failed reading. */
const AI_REFUSALS = {
  token_cap: "rules.evidence_token_cap",
  key_unusable: "rules.evidence_no_key",
  reading_timeout: "rules.evidence_read_timeout",
  // Its transport limit, which a raised `evidence.max_file_mb` does not move.
  file_too_large: "rules.evidence_too_large",
} as const;

async function refusalOf(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  if (res.status === 403 && body?.error === "consent_required")
    return new EvidenceNotPermittedError();
  const code = Object.entries(AI_REFUSALS).find(([error]) => error === body?.error)?.[1];
  return new EvidenceNotReadError(code ?? "rules.evidence_reading_failed");
}

/** The `ai` answer: the facts, null for an unreadable file, undefined when it is not the shape. */
function parseAnswer(body: unknown): ExtractedEvidence | null | undefined {
  const answer = body as { ok?: unknown; data?: { facts?: unknown } } | null;
  if (answer?.ok !== true) return undefined;
  const facts = answer.data?.facts;
  if (facts === null) return null;
  const f = facts as Record<string, unknown> | undefined;
  const kind = EvidenceKindSchema.safeParse(f?.kind);
  if (
    !f ||
    !kind.success ||
    !textOrNull(f.startAt) ||
    !textOrNull(f.endAt) ||
    !textOrNull(f.timeText) ||
    (f.timeSource !== "metadata" && f.timeSource !== "content") ||
    typeof f.text !== "string" ||
    typeof f.contentMatches !== "boolean"
  )
    return undefined;
  return {
    kind: kind.data,
    startAt: f.startAt,
    endAt: f.endAt,
    timeText: f.timeText,
    timeSource: f.timeSource,
    text: f.text,
    contentMatches: f.contentMatches,
  };
}

export function createAiEvidenceReader(opts: {
  aiUrl: () => string;
  fetchFn?: FetchPolicy["fetchFn"];
  warn?: (msg: string, fields: Record<string, unknown>) => void;
}): EvidenceReader {
  return async (file, context) => {
    const doFetch = opts.fetchFn ?? ((u: string, i?: RequestInit) => fetch(u, i));
    const { signal } = context;
    // Also dropped when the time for the whole answer is over, not only after this read's own.
    const fetchFn: FetchPolicy["fetchFn"] = signal
      ? (u, i) => doFetch(u, { ...i, signal: AbortSignal.any([signal, i!.signal!]) })
      : doFetch;
    try {
      // Not idempotent: each call spends the user's tokens.
      const res = await fetchWithPolicy(
        `${opts.aiUrl()}/evidence/read`,
        {
          method: "POST",
          headers: { "x-user-id": context.userId, "content-type": "application/json" },
          body: JSON.stringify({
            faultId: context.faultId,
            faultType: context.faultType,
            mimeType: file.mimeType,
            fileBase64: file.bytes.toString("base64"),
          }),
        },
        { timeoutMs: EVIDENCE_READ_TIMEOUT_MS, fetchFn },
      );
      if (!res.ok) {
        opts.warn?.("evidence not read", { status: res.status });
        throw await refusalOf(res);
      }
      const facts = parseAnswer(await res.json());
      if (facts !== undefined) return facts;
      opts.warn?.("evidence not read", { status: res.status });
      throw new EvidenceNotReadError("rules.evidence_reading_failed");
    } catch (error) {
      if (error instanceof EvidenceNotPermittedError || error instanceof EvidenceNotReadError)
        throw error;
      opts.warn?.("evidence not read", {
        errorName: error instanceof Error ? error.name : "unknown",
      });
      // The caller stopped the read when its own time ran out, and says so itself.
      if (signal?.aborted) return null;
      throw new EvidenceNotReadError("rules.evidence_reading_failed");
    }
  };
}
