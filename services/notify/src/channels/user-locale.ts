import { LocaleSchema, type Locale } from "@my-wife/contracts";

const TIMEOUT_MS = 5000;

/**
 * Reads the user's profile language from identity (`GET /profile/locale` with `x-user-id`).
 * Throws when it cannot be read; the caller chooses the fallback.
 */
export function createUserLocaleReader(
  identityUrl: string,
  fetchFn: typeof fetch = fetch,
): (userId: string) => Promise<Locale> {
  return async (userId) => {
    const res = await fetchFn(`${identityUrl}/profile/locale`, {
      headers: { "x-user-id": userId },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`identity answered ${res.status}`);
    const body = (await res.json()) as { data?: { locale?: unknown } };
    return LocaleSchema.parse(body.data?.locale);
  };
}
