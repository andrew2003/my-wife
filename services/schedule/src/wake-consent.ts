/**
 * Reads the `wake_photo` consent from identity (`GET /consents/wake_photo/check`). It throws when
 * identity gives no clear answer, so a raise to `commit` is refused rather than assumed allowed.
 */
export function createWakeConsentReader(
  identityUrl: string | (() => string),
  fetchFn: typeof fetch = fetch,
  timeoutMs = 5000,
): (userId: string) => Promise<boolean> {
  return async (userId) => {
    const base = typeof identityUrl === "function" ? identityUrl() : identityUrl;
    const res = await fetchFn(`${base}/consents/wake_photo/check`, {
      headers: { "x-user-id": userId },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`consent check failed: ${res.status}`);
    const body = (await res.json()) as { data?: { granted?: unknown } };
    if (typeof body.data?.granted !== "boolean") throw new Error("consent check invalid");
    return body.data.granted;
  };
}
