import { translate } from "../lib/i18n";
import { getRequestLocale } from "../lib/request-context";

/** Shown with HTTP 403 when a page calls `forbidden()`; today only `/admin` does. */
export default async function Forbidden() {
  const locale = await getRequestLocale();
  return (
    <div className="settings">
      <main className="settings-main">
        <section className="settings-card">
          <p role="alert" className="settings-note">
            {translate(locale, "admin.forbidden")}
          </p>
        </section>
      </main>
    </div>
  );
}
