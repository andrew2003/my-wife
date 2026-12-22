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
    /** Fails closed: without a clear yes from identity nothing leaves the service. */
    hasEvidenceConsent: async (userId: string): Promise<boolean> => {
      try {
        const res = await fetchFn(`${o.identityUrl}/consents/evidence/check`, {
          headers: { "x-user-id": userId },
          signal: AbortSignal.timeout(CONSENT_TIMEOUT_MS),
        });
        const body = (res.ok ? await res.json() : null) as {
          ok?: boolean;
          data?: { granted?: unknown };
        } | null;
        return body?.ok === true && body.data?.granted === true;
      } catch (error) {
        o.warn?.(
          { errorName: error instanceof Error ? error.name : "unknown" },
          "evidence consent not checked",
        );
        return false;
      }
    },
  };
}
