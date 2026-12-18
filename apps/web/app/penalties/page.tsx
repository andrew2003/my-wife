import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** Faults and penalties are one tab of the budget; the old address leads there. */
export default function PenaltiesPage(): never {
  return redirect("/budget?tab=penalties");
}
