import { cookies, headers } from "next/headers";
import { resolveGatewayUrl } from "./gateway-url.mjs";
import type { Locale } from "./i18n";
import { resolveLocale } from "./locale";
import { MODE_COOKIE, parseMode, parseSkin, SKIN_COOKIE, type Mode, type Skin } from "./theme";
import { LOGIN_PATH, PATH_HEADER } from "./auth-guard";
import { fetchSession, LOCALE_COOKIE, SESSION_COOKIE, type CurrentUser } from "./session";

export interface RequestContext {
  locale: Locale;
  user: CurrentUser | null;
  appearance: { skin: Skin; mode: Mode };
  /** Path of the page being rendered, set by the middleware. */
  path: string | undefined;
  /** Only probed on the sign-in screen: the gateway could not say who the visitor is. */
  signInUnavailable: boolean;
}

/** Locale: cookie, profile, Accept-Language, then UI_LANGUAGE. */
export async function getRequestContext(): Promise<RequestContext> {
  const store = await cookies();
  const gateway = resolveGatewayUrl(process.env);
  const requestHeaders = await headers();
  const path = requestHeaders.get(PATH_HEADER) ?? undefined;
  const token = store.get(SESSION_COOKIE)?.value;
  // The sign-in screen asks even without a cookie, to report a service that is down.
  const session =
    token || path === LOGIN_PATH
      ? await fetchSession(token, gateway)
      : { user: null, unavailable: false };
  const { user } = session;
  const locale = resolveLocale({
    cookie: store.get(LOCALE_COOKIE)?.value,
    profile: user?.locale,
    signedIn: user !== null,
    acceptLanguage: requestHeaders.get("accept-language"),
  });
  const appearance = {
    skin: parseSkin(store.get(SKIN_COOKIE)?.value),
    mode: parseMode(store.get(MODE_COOKIE)?.value),
  };
  return { locale, user, appearance, path, signInUnavailable: session.unavailable };
}

/** The locale of the current request, for pages and metadata. */
export async function getRequestLocale(): Promise<Locale> {
  return (await getRequestContext()).locale;
}
