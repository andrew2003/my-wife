import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The debts are edited in one place: the Debts tab of the budget. */
export default function DebtsPage(): never {
  return redirect("/budget?tab=debts");
}
