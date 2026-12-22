/**
 * Reads the user's effective settings from identity (`GET /settings` with `x-user-id`).
 * On any failure it returns an empty object, so callers fall back to registry defaults. With
 * `strict` it throws instead, for callers that must not judge or change state on defaults.
 */
export function createSettingsReader(
  identityUrl: string | (() => string),
  fetchFn: typeof fetch = fetch,
  { strict = false }: { strict?: boolean } = {},
): (userId: string) => Promise<Record<string, unknown>> {
  const unavailable = (): Record<string, unknown> => {
    if (strict) throw new Error("schedule.settings_unavailable");
    return {};
  };
  return async (userId) => {
    let values: unknown;
    try {
      const res = await fetchFn(
        `${typeof identityUrl === "function" ? identityUrl() : identityUrl}/settings`,
        { headers: { "x-user-id": userId } },
      );
      if (!res.ok) return unavailable();
      const body = (await res.json()) as { ok?: boolean; data?: { values?: unknown } };
      values = body.ok ? body.data?.values : undefined;
    } catch {
      return unavailable();
    }
    return values && typeof values === "object"
      ? (values as Record<string, unknown>)
      : unavailable();
  };
}
