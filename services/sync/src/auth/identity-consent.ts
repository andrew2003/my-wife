import type { ConsentKind } from "@my-wife/contracts";

type FetchLike = (url: string, init: { headers: Record<string, string> }) => Promise<Response>;

/**
 * Reads one consent of a user from identity; anything but a clear "granted" is a refusal. With
 * `strict` an identity that cannot answer throws instead, for callers that drop tokens on a
 * refusal.
 */
export function createConsentReader(deps: {
  identityUrl: string | (() => string);
  kind: ConsentKind;
  fetch?: FetchLike;
  strict?: boolean;
}): (userId: string) => Promise<boolean> {
  const doFetch: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const unreadable = () => {
    if (deps.strict) throw new Error("consent_unavailable");
    return false;
  };
  return async (userId) => {
    const base = typeof deps.identityUrl === "function" ? deps.identityUrl() : deps.identityUrl;
    try {
      const res = await doFetch(`${base}/consents/${deps.kind}/check`, {
        headers: { "x-user-id": userId },
      });
      if (!res.ok) return unreadable();
      const body = (await res.json()) as { data?: { granted?: unknown } };
      return body.data?.granted === true;
    } catch {
      return unreadable();
    }
  };
}
