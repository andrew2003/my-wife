import { SettingsScreen } from "../../components/settings-screen";
import { parseSection } from "../../lib/settings-look";
import { getRequestContext } from "../../lib/request-context";

export const dynamic = "force-dynamic";

/** Settings: one page with a section menu; `?section=look` opens a section directly. */
export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ section?: string | string[] }>;
}) {
  const { locale, appearance, user } = await getRequestContext();
  const raw = (await searchParams).section;
  const section = parseSection(Array.isArray(raw) ? raw[0] : raw);
  return (
    <SettingsScreen
      locale={locale}
      section={section}
      mode={appearance.mode}
      email={user?.email ?? ""}
    />
  );
}
