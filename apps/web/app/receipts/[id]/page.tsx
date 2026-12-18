import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** Confirming a new mail template is done on the unusual transactions tab of the budget. */
export default function ReceiptPage(): never {
  return redirect("/budget?tab=unusual");
}
