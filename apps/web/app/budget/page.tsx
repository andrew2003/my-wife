import { BudgetOverviewScreen } from "../../components/budget-overview-screen";
import { getRequestContext } from "../../lib/request-context";

export const dynamic = "force-dynamic";

/** Budget: six tabs, chosen with `?tab=` (default overview); transactions take `?range=`, history `?mode=`. */
export default async function BudgetPage({
  searchParams,
}: {
  searchParams: Promise<{
    tab?: string | string[];
    range?: string | string[];
    mode?: string | string[];
  }>;
}) {
  const { locale, appearance } = await getRequestContext();
  const { tab, range, mode } = await searchParams;
  const first = (raw?: string | string[]) => (Array.isArray(raw) ? raw[0] : raw);
  return (
    <BudgetOverviewScreen
      locale={locale}
      initialTab={first(tab)}
      initialRange={first(range)}
      initialHistoryMode={first(mode)}
      mode={appearance.mode}
    />
  );
}
