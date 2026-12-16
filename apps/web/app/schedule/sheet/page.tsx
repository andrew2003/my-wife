import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The old sheet path; the timetable sheet replaced it. */
export default function TimetableSheetPage() {
  redirect("/schedule/timetable");
}
