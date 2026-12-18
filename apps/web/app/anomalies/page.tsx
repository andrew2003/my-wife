import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The anomaly inbox is the unusual transactions tab of the budget; the old address leads there. */
export default function AnomaliesPage(): never {
  return redirect("/budget?tab=unusual");
}
