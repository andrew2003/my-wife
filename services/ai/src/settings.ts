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
