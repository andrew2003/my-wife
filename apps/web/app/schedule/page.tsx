import { ScheduleScreen } from "../../components/schedule-screen";
import { getRequestContext } from "../../lib/request-context";

export const dynamic = "force-dynamic";

/** Schedule: four tabs, chosen with `?tab=today|week|month|review` (default today). */
export default async function SchedulePage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const { locale } = await getRequestContext();
  const raw = (await searchParams).tab;
  return <ScheduleScreen locale={locale} initialTab={Array.isArray(raw) ? raw[0] : raw} />;
}
