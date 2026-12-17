/**
 * What ingest reads from identity. A read that fails throws: guessing a refusal or an empty
 * sender map would lose genuine bank mail, while an error lets the delivery be tried again.
 */
import { BankSenderMapEntrySchema, SETTINGS } from "@my-wife/contracts";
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
const HOLD_WINDOW_KEY = "ingest.hold_match_window_hours";
const TEST_TIMEOUT_KEY = "ingest.test_read_timeout_minutes";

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

  /** The user's setting; undefined (so the service default applies) when identity has none. */
  async function setting(
    key: typeof HOLD_WINDOW_KEY | typeof TEST_TIMEOUT_KEY,
    userId: string,
  ): Promise<number | undefined> {
    const { values } = await read("/settings", userId);
    const value = SETTINGS[key].schema.safeParse(
      (values as Record<string, unknown> | undefined)?.[key],
    );
    return value.success ? (value.data as number) : undefined;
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
    holdMatchWindowHours: (userId: string) => setting(HOLD_WINDOW_KEY, userId),
    testReadTimeoutMinutes: (userId: string) => setting(TEST_TIMEOUT_KEY, userId),
  };
}
