import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** Until the timetable sheet screen (issue 670) exists, its path opens the current sheet (L-3). */
export default function TimetablePage() {
  redirect("/schedule/sheet");
}
