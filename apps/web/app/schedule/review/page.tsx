import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The old weekly review page: the schedule screen has a review tab now. */
export default function WeeklyReviewPage() {
  redirect("/schedule?tab=review");
}
