import { RoutinesScreen } from "../../components/routines-screen";
import { getRequestContext } from "../../lib/request-context";

export const dynamic = "force-dynamic";

export default async function RoutinesPage() {
  const { locale } = await getRequestContext();
  return <RoutinesScreen locale={locale} />;
}
