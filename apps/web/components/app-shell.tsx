import type { ReactNode } from "react";
import { artDirectory } from "../lib/art";
import type { Locale } from "../lib/i18n";
import { CompanionPanel } from "./companion-panel";
import type { CurrentUser } from "../lib/session";
import { DEFAULT_MODE, DEFAULT_SKIN, type Mode, type Skin } from "../lib/theme";
import { ArtProvider } from "./art-context";
import { LocaleCookieSync } from "./locale-cookie-sync";
import { ProductTour } from "./product-tour";
import { SubNav } from "./sub-nav";
import { TopBar } from "./top-bar";

export function AppShell({
  locale,
  user,
  mode = DEFAULT_MODE,
  skin = DEFAULT_SKIN,
  children,
}: {
  locale: Locale;
  user: CurrentUser;
  mode?: Mode;
  skin?: Skin;
  children: ReactNode;
}) {
  return (
    <ArtProvider artAvailable={artDirectory(process.env) !== null}>
      <div className="shell">
        <TopBar
          locale={locale}
          user={user}
          mode={mode}
          skin={skin}
          artAvailable={artDirectory(process.env) !== null}
        />
        <SubNav locale={locale} role={user.role} />
        <div className="shell-body">
          <div className="shell-content content">{children}</div>
          <CompanionPanel locale={locale} artAvailable={artDirectory(process.env) !== null} />
        </div>
        <ProductTour locale={locale} />
        <LocaleCookieSync profileLocale={user.locale} />
      </div>
    </ArtProvider>
  );
}
