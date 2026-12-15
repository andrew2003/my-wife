"use client";

import { usePathname } from "next/navigation";
import { subNavItems } from "../lib/nav";
import { translate, type Locale } from "../lib/i18n";

/**
 * Small pill row under the top bar listing the pages of the active tab, so every page stays
 * reachable. It scrolls sideways in its own area when the pages do not fit.
 */
export function SubNav({ locale, role }: { locale: Locale; role: string }) {
  const pathname = usePathname();
  const items = pathname ? subNavItems(pathname, role) : [];
  if (items.length === 0) return null;
  return (
    <nav className="mw-subnav" aria-label={translate(locale, "topbar.sub_nav")}>
      {items.map((item) => (
        <a
          key={item.href}
          href={item.href}
          aria-current={item.href === pathname ? "page" : undefined}
        >
          {translate(locale, item.labelKey)}
        </a>
      ))}
    </nav>
  );
}
