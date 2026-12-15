import { translate } from "../../lib/i18n";
import { getRequestLocale } from "../../lib/request-context";

export const dynamic = "force-dynamic";

/** Placeholder until the To do screen (MW-286) lands, so the tab does not lead to a 404. */
export default async function TodoPage() {
  const locale = await getRequestLocale();
  return (
    <main>
      <h1>{translate(locale, "nav.todo")}</h1>
      <p>{translate(locale, "todo.coming_soon")}</p>
    </main>
  );
}
