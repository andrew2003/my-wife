import { BudgetSheetScreen } from "../../../components/budget-sheet-screen";
import { parseSheetQuery } from "../../../lib/budget-sheet";
import { getRequestContext } from "../../../lib/request-context";

export const dynamic = "force-dynamic";

export default async function BudgetSheetPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string | string[]; cycle?: string | string[] }>;
}) {
  const { locale } = await getRequestContext();
  const { tab, cycle } = await searchParams;
  const query = parseSheetQuery(tab, cycle);
  return (
    <main>
      <BudgetSheetScreen locale={locale} initialTab={query.tab} initialCycle={query.cycle} />
    </main>
  );
}
