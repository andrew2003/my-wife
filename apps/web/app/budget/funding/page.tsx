import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The transfer list is a tab of the budget sheet; the old address leads there. */
export default function FundingPage(): never {
  return redirect("/budget/sheet?tab=transfers&cycle=current");
}
