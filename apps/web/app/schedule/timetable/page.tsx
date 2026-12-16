import { TimetableScreen } from "../../../components/timetable-screen";
import { getRequestContext } from "../../../lib/request-context";

export const dynamic = "force-dynamic";

/** Timetable sheet: `?tab=blocks|week` (default blocks). */
export default async function TimetablePage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const { locale } = await getRequestContext();
  const raw = (await searchParams).tab;
  return <TimetableScreen locale={locale} initialTab={Array.isArray(raw) ? raw[0] : raw} />;
}
