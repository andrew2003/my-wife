import type { LlmKeyService } from "../keys";
import { ProviderEvidenceReadModel } from "./provider-read-model";

const CONSENT_TIMEOUT_MS = 5_000;

export interface EvidenceProductionOptions {
  identityUrl: string;
  readSettings: (userId: string) => Promise<Record<string, unknown>>;
  /** The key service of the running app, asked at call time. */
  keys: () => LlmKeyService;
  fetchFn?: typeof fetch;
  warn?: (fields: Record<string, unknown>, message: string) => void;
}

/**
 * Reads the `evidence` consent from identity. Fails closed: without a clear yes nothing leaves the
 * service. False is identity's clear no (never given, revoked or outdated); no usable answer throws,
 * so the user is not told to give a consent they may already have given.
 */
export function createEvidenceConsentReader(
  identityUrl: string,
  fetchFn: typeof fetch = fetch,
  warn?: EvidenceProductionOptions["warn"],
): (userId: string) => Promise<boolean> {
  return async (userId) => {
    try {
      const res = await fetchFn(`${identityUrl}/consents/evidence/check`, {
        headers: { "x-user-id": userId },
        signal: AbortSignal.timeout(CONSENT_TIMEOUT_MS),
      });
      const body = (res.ok ? await res.json() : null) as {
        ok?: boolean;
        data?: { granted?: unknown };
      } | null;
      if (body?.ok !== true) throw new Error("consent_unanswered");
      return body.data?.granted === true;
    } catch (error) {
      warn?.(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "evidence consent not checked",
      );
      throw error;
    }
  };
}

/** What the deployed `ai` container reads evidence with (main.ts). */
export function createEvidenceProductionDeps(o: EvidenceProductionOptions) {
  const fetchFn = o.fetchFn ?? fetch;
  return {
    evidenceModel: new ProviderEvidenceReadModel({
      resolveKey: (userId) => o.keys().resolve(userId, "primary"),
      listModels: async (userId) => (await o.keys().models(userId)).models,
      readSettings: o.readSettings,
      fetchFn,
    }),
    hasEvidenceConsent: createEvidenceConsentReader(o.identityUrl, fetchFn, o.warn),
  };
}
