/**
 * What ingest reads from identity. A read that fails throws: guessing a refusal or an empty
 * sender map would lose genuine bank mail, while an error lets the delivery be tried again.
 */
import {
  BankSenderMapEntrySchema,
  SETTINGS,
  type SettingKey,
  type SettingValue,
} from "@my-wife/contracts";
import type { LearningSettings } from "./learning";
import type { SenderMapEntry } from "./pipeline";

export class IdentityUnavailableError extends Error {
  override name = "IdentityUnavailableError";
}

export type IdentityFetch = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

/** Transport limit of one read, not a user rule. */
const READ_TIMEOUT_MS = 3_000;

export function createIdentityClient(deps: {
  identityUrl: string | (() => string);
  fetch?: IdentityFetch;
}) {
  const doFetch: IdentityFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  async function read(path: string, userId: string): Promise<Record<string, unknown>> {
    const base = typeof deps.identityUrl === "function" ? deps.identityUrl() : deps.identityUrl;
    try {
      const res = await doFetch(`${base}${path}`, {
        headers: { "x-user-id": userId },
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      if (res.ok) {
        const body = (await res.json()) as { data?: Record<string, unknown> };
        if (body.data) return body.data;
      }
    } catch {
      // reported below, without the address or any response content
    }
    throw new IdentityUnavailableError(`identity read failed: ${path}`);
  }

  async function userValues(userId: string): Promise<Record<string, unknown>> {
    const { values } = await read("/settings", userId);
    return (values ?? {}) as Record<string, unknown>;
  }

  /** One setting; undefined (so the service default applies) when absent or invalid. */
  function pick<K extends SettingKey>(
    values: Record<string, unknown>,
    key: K,
  ): SettingValue<K> | undefined {
    const value = SETTINGS[key].schema.safeParse(values[key]);
    return value.success ? (value.data as SettingValue<K>) : undefined;
  }

  return {
    async emailConsent(userId: string): Promise<boolean> {
      const { granted } = await read("/consents/email/check", userId);
      if (typeof granted !== "boolean") throw new IdentityUnavailableError("no consent answer");
      return granted;
    },
    async senderMap(userId: string): Promise<SenderMapEntry[]> {
      const { entries } = await read("/sender-map", userId);
      const parsed = BankSenderMapEntrySchema.array().safeParse(entries);
      if (!parsed.success) throw new IdentityUnavailableError("malformed sender map");
      return parsed.data;
    },
    holdMatchWindowHours: async (userId: string) =>
      pick(await userValues(userId), "ingest.hold_match_window_hours"),
    testReadTimeoutMinutes: async (userId: string) =>
      pick(await userValues(userId), "ingest.test_read_timeout_minutes"),
    mailRetentionDays: async (userId: string) =>
      pick(await userValues(userId), "ingest.mail_retention_days"),
    async learningSettings(userId: string): Promise<Partial<LearningSettings>> {
      const values = await userValues(userId);
      return {
        confidenceFloor: pick(values, "ingest.llm_confidence_floor"),
        promotionMatches: pick(values, "ingest.template_promotion_matches"),
        demotionFailures: pick(values, "ingest.template_demotion_failures"),
        firstConfirmation: pick(values, "ingest.template_first_confirmation"),
      };
    },
  };
}
