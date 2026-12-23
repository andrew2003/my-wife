/**
 * Reads an evidence file through `ai` (`POST /evidence/read`), which sends it to the user's own
 * model under the `evidence` consent. The answer is a proposal of facts; `evidence.ts` checks the
 * time and `reviewEvidence` decides. Any failure reads nothing, so the file is refused and the
 * fault is not touched. The file and the answer are never logged.
 */
import { EvidenceKindSchema } from "@my-wife/contracts";
import { fetchWithPolicy, type FetchPolicy } from "@my-wife/service-kit";
import type { EvidenceReader, ExtractedEvidence } from "./evidence";

/**
 * Longest one read may take, longer than `ai` waits for the provider. The time for all files of
 * an answer (`EVIDENCE_READ_BUDGET_MS`) usually ends first.
 */
export const EVIDENCE_READ_TIMEOUT_MS = 28_000;

const textOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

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
            faultType: context.faultType,
            mimeType: file.mimeType,
            fileBase64: file.bytes.toString("base64"),
          }),
        },
        { timeoutMs: EVIDENCE_READ_TIMEOUT_MS, fetchFn },
      );
      const facts = parseAnswer(res.ok ? await res.json() : null);
      if (facts === undefined) opts.warn?.("evidence not read", { status: res.status });
      return facts ?? null;
    } catch (error) {
      opts.warn?.("evidence not read", {
        errorName: error instanceof Error ? error.name : "unknown",
      });
      return null;
    }
  };
}
