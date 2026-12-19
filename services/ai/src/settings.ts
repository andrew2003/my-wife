import type { Locale } from "@my-wife/contracts";

/**
 * Reads the user's effective settings from identity (`GET /settings` with `x-user-id`).
 * Returns an empty object on any failure so callers fall back to registry defaults.
 */
export function createSettingsReader(
  identityUrl: string,
  fetchFn: typeof fetch = fetch,
): (userId: string) => Promise<Record<string, unknown>> {
  return async (userId) => {
    try {
      const res = await fetchFn(`${identityUrl}/settings`, { headers: { "x-user-id": userId } });
      if (!res.ok) return {};
      const body = (await res.json()) as { ok?: boolean; data?: { values?: unknown } };
      const values = body.data?.values;
      return body.ok && values && typeof values === "object"
        ? (values as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  };
}

/**
 * Writes one setting through identity (`PUT /settings` with `x-user-id`). Identity validates the
 * value against the registry; a failed write throws so the caller does not report a save.
 */
export function createSettingsWriter(
  identityUrl: string,
  fetchFn: typeof fetch = fetch,
): (userId: string, key: string, value: unknown) => Promise<void> {
  return async (userId, key, value) => {
    const res = await fetchFn(`${identityUrl}/settings`, {
      method: "PUT",
      headers: { "x-user-id": userId, "content-type": "application/json" },
      body: JSON.stringify({ key, value }),
    });
    if (!res.ok) throw new Error(`settings write failed: ${res.status}`);
  };
}

/**
 * Like `createSettingsReader`, but a failed read (network, timeout, non-OK reply) throws instead of
 * returning `{}`, so a caller that writes back never mistakes a failed read for "nothing stored".
 */
export function createStrictSettingsReader(
  identityUrl: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 5000,
): (userId: string) => Promise<Record<string, unknown>> {
  return async (userId) => {
    const res = await fetchFn(`${identityUrl}/settings`, {
      headers: { "x-user-id": userId },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`settings read failed: ${res.status}`);
    const body = (await res.json()) as { ok?: boolean; data?: { values?: unknown } };
    const values = body.data?.values;
    if (!body.ok || !values || typeof values !== "object") throw new Error("settings read invalid");
    return values as Record<string, unknown>;
  };
}

/** Reads the user's profile language from identity (`GET /profile/locale` with `x-user-id`). */
export function createLocaleReader(
  identityUrl: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 3000,
): (userId: string) => Promise<Locale | null> {
  return async (userId) => {
    try {
      const res = await fetchFn(`${identityUrl}/profile/locale`, {
        headers: { "x-user-id": userId },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { ok?: boolean; data?: { locale?: unknown } };
      const locale = body.data?.locale;
      return body.ok && (locale === "vi" || locale === "en") ? locale : null;
    } catch {
      return null;
    }
  };
}
