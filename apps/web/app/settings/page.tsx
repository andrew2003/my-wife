import { translate } from "../../lib/i18n";
import { getRequestLocale } from "../../lib/request-context";

export const dynamic = "force-dynamic";

/** Placeholder until the settings screen (MW-291) lands, so the tab does not lead to a 404. */
export default async function SettingsPage() {
  const locale = await getRequestLocale();
  return (
    <main>
      <h1>{translate(locale, "nav.settings")}</h1>
      <p>{translate(locale, "settings.coming_soon")}</p>
    </main>
  );
}
