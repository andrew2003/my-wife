import Link from "next/link";
import type { ReactNode } from "react";
import { ADMIN_SECTIONS, type AdminSection } from "../lib/allowlist";
import { translate, type Locale } from "../lib/i18n";

/** The admin page: a section menu like the one of Settings, then the open section. */
export function AdminSectionsView({
  locale,
  section,
  children,
}: {
  locale: Locale;
  section: AdminSection;
  children: ReactNode;
}) {
  const t = (key: string) => translate(locale, key);
  return (
    <div className="settings">
      <nav aria-label={t("admin.menu.label")} className="settings-menu">
        <h1 className="settings-title">{t("admin.title")}</h1>
        {ADMIN_SECTIONS.map((id) => (
          <Link
            key={id}
            href={id === "allowlist" ? "/admin" : `/admin?section=${id}`}
            className="settings-menu-item"
            {...(id === section ? { "aria-current": "page" as const } : {})}
          >
            {t(`admin.section.${id}`)}
          </Link>
        ))}
      </nav>
      <main className="settings-main">{children}</main>
    </div>
  );
}
