import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { AppShell } from "../components/app-shell";
import { artDirectory } from "../lib/art";
import { guardRedirect } from "../lib/auth-guard";
import { translate } from "../lib/i18n";
import { getRequestContext, getRequestLocale } from "../lib/request-context";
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

export async function generateMetadata() {
  const locale = await getRequestLocale();
  return {
    title: translate(locale, "app.name"),
    description: translate(locale, "app.description"),
    manifest: "/manifest.webmanifest",
  };
}

export async function generateViewport() {
  const { appearance, user } = await getRequestContext();
  const colors = themeColors(user ? appearance.skin : DEFAULT_SKIN);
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
  const target = guardRedirect(path, user);
  if (target) redirect(target);
  return (
    <html
      lang={locale}
      // The signed-out screen is always navy, whatever the skin cookie says.
      data-skin={user ? appearance.skin : DEFAULT_SKIN}
      data-art={artDirectory(process.env) ? "private" : "fallback"}
      data-mode={appearance.mode === "system" ? undefined : appearance.mode}
    >
      <body>
        {user ? (
          <AppShell locale={locale} user={user} mode={appearance.mode} skin={appearance.skin}>
            {children}
          </AppShell>
        ) : (
          children
        )}
      </body>
    </html>
  );
}
