import { CalendarConnectScreen } from "../../../components/calendar-connect-screen";
import { getRequestContext } from "../../../lib/request-context";

export const dynamic = "force-dynamic";

/** Calendar connection: Google and Apple Calendar, what to sync and the comparison. */
export default async function CalendarPage() {
  const { locale } = await getRequestContext();
  return <CalendarConnectScreen locale={locale} />;
}
