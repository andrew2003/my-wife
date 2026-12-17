import type { ConsentKind } from "@my-wife/contracts";

type FetchLike = (url: string, init: { headers: Record<string, string> }) => Promise<Response>;

/** Reads one consent of a user from identity; anything but a clear "granted" is a refusal. */
export function createConsentReader(deps: {
  identityUrl: string | (() => string);
  kind: ConsentKind;
  fetch?: FetchLike;
}): (userId: string) => Promise<boolean> {
  const doFetch: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  return async (userId) => {
    const base = typeof deps.identityUrl === "function" ? deps.identityUrl() : deps.identityUrl;
    try {
      const res = await doFetch(`${base}/consents/${deps.kind}/check`, {
        headers: { "x-user-id": userId },
      });
      if (!res.ok) return false;
      const body = (await res.json()) as { data?: { granted?: unknown } };
      return body.data?.granted === true;
    } catch {
      return false;
    }
  };
}
