import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The old today page: the schedule screen has a today tab now. */
export default function TodayPage() {
  redirect("/schedule?tab=today");
}
