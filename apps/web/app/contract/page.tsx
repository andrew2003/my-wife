import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The commitment is read and signed on the budget sheet; the old address leads there. */
export default function ContractPage(): never {
  return redirect("/budget/sheet?tab=rules&cycle=next");
}
