"use client";

import { usePathname } from "next/navigation";
import { areaForRoute, hasOwnHeader, NAV_TABS } from "../lib/nav";
import { translate, type Locale } from "../lib/i18n";
import type { CurrentUser } from "../lib/session";
import type { Mode, Skin } from "../lib/theme";
import { AccountMenu } from "./account-menu";
import { DarkSwitch } from "./dark-switch";
import { LocaleSwitch } from "./locale-switch";
import { Mascot } from "./mascot";

/** Top bar of the canvas: logo, seven tabs, VI/EN switch, dark switch and account menu. */
export function TopBar({
  locale,
  user,
  mode,
  skin,
  artAvailable,
}: {
  locale: Locale;
  user: CurrentUser;
  mode: Mode;
  skin: Skin;
  artAvailable: boolean;
}) {
  const pathname = usePathname();
  const active = pathname ? areaForRoute(pathname) : null;
  // The focus session draws its own header with a back link.
  if (pathname && hasOwnHeader(pathname)) return null;
  return (
    <header className="mw-topbar">
      <a className="mw-brand" href="/" aria-label={translate(locale, "topbar.home_label")}>
        <span className="mw-logo">
          <Mascot artKey="logo" size="small" alt="" available={artAvailable} mode={mode} />
        </span>
        <span className="mw-brand-name">{translate(locale, "app.name")}</span>
      </a>
      <nav className="mw-topnav" aria-label={translate(locale, "nav.label")}>
        {NAV_TABS.map((tab) => (
          <a
            key={tab.id}
            href={tab.href}
            className="mw-tab"
            aria-current={tab.id === active ? "page" : undefined}
          >
            {translate(locale, tab.labelKey)}
          </a>
        ))}
      </nav>
      <LocaleSwitch locale={locale} />
      <DarkSwitch locale={locale} mode={mode} skin={skin} />
      <AccountMenu locale={locale} user={user} />
    </header>
  );
}
