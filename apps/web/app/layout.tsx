import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { AppShell } from "../components/app-shell";
import { artDirectory } from "../lib/art";
import { guardRedirect, LOGIN_PATH, SETUP_PATH } from "../lib/auth-guard";
import { resolveGatewayUrl } from "../lib/gateway-url.mjs";
import { translate } from "../lib/i18n";
import { getRequestContext, getRequestLocale } from "../lib/request-context";
import { fetchContractSigned, SESSION_COOKIE } from "../lib/session";
import { DEFAULT_SKIN, themeColors } from "../lib/theme";
import "./fonts.css";
import "./tokens.css";
import "./globals.css";
import "./ui.css";
import "./topbar.css";
import "./schedule.css";
import "./timetable.css";
import "./routines.css";
import "./focus.css";
import "./home.css";
import "./budget.css";
import "./settings.css";
import "./signin.css";
import "./onboarding.css";

export async function generateMetadata() {
  const locale = await getRequestLocale();
  return {
    title: translate(locale, "app.name"),
    description: translate(locale, "app.description"),
    manifest: "/manifest.webmanifest",
  };
}

export async function generateViewport() {
  const { appearance, user, path } = await getRequestContext();
  const colors = themeColors(user && path !== SETUP_PATH ? appearance.skin : DEFAULT_SKIN);
  return {
    themeColor: [
      { media: "(prefers-color-scheme: light)", color: colors.light },
      { media: "(prefers-color-scheme: dark)", color: colors.dark },
    ],
  };
}

export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: ReactNode }) {
  const { locale, user, appearance, path } = await getRequestContext();
  const signed =
    user?.state === "onboarding" && path !== SETUP_PATH && path !== LOGIN_PATH
      ? await fetchContractSigned(
          (await cookies()).get(SESSION_COOKIE)?.value,
          resolveGatewayUrl(process.env),
        )
      : false;
  const target = guardRedirect(path, user, signed);
  if (target) redirect(target);
  // First-time setup has its own header and aside, and is always navy (Q-0025).
  const shell = path === SETUP_PATH ? null : user;
  return (
    <html
      lang={locale}
      // The signed-out and setup screens are always navy, whatever the skin cookie says.
      data-skin={shell ? appearance.skin : DEFAULT_SKIN}
      data-art={artDirectory(process.env) ? "private" : "fallback"}
      data-mode={appearance.mode === "system" ? undefined : appearance.mode}
    >
      <body>
        {shell ? (
          <AppShell locale={locale} user={shell} mode={appearance.mode} skin={appearance.skin}>
            {children}
          </AppShell>
        ) : (
          children
        )}
      </body>
    </html>
  );
}
