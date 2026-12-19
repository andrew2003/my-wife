import { UserSchema } from "@my-wife/contracts";
import type { z } from "zod";

export const SESSION_COOKIE = "mw_session";
export const LOCALE_COOKIE = "mw_locale";

export type CurrentUser = z.infer<typeof UserSchema>;

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface Session {
  user: CurrentUser | null;
  /** The gateway was unreachable or answered 5xx, so nothing is known about the visitor. */
  unavailable: boolean;
}

/** Asks the gateway who the session cookie belongs to; works without a cookie too. */
export async function fetchSession(
  token: string | undefined,
  gatewayUrl: string,
  doFetch: FetchLike = fetch,
): Promise<Session> {
  try {
    const res = await doFetch(`${gatewayUrl}/api/me`, {
      headers: token ? { cookie: `${SESSION_COOKIE}=${token}` } : {},
      cache: "no-store",
    });
    if (!res.ok) return { user: null, unavailable: res.status >= 500 };
    const body = (await res.json()) as { data?: { user?: unknown } };
    const parsed = UserSchema.safeParse(body.data?.user);
    return { user: parsed.success ? parsed.data : null, unavailable: false };
  } catch {
    return { user: null, unavailable: true };
  }
}

/** The signed-in user, without a gateway call when there is no cookie. Failures mean anonymous. */
export async function fetchCurrentUser(
  token: string | undefined,
  gatewayUrl: string,
  doFetch: FetchLike = fetch,
): Promise<CurrentUser | null> {
  if (!token) return null;
  return (await fetchSession(token, gatewayUrl, doFetch)).user;
}
