import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The cycle close screen is not on the canvas; past cycles are on the budget history tab. */
export default function CycleClosePage(): never {
  return redirect("/budget?tab=history");
}
