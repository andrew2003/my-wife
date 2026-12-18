import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The focus session screen moved to `/schedule/focus`; old links keep their task or session. */
export default async function MonitorPage({
  searchParams,
}: {
  searchParams: Promise<{ sessionId?: string; taskId?: string }>;
}) {
  const { sessionId, taskId } = await searchParams;
  const query = new URLSearchParams();
  if (sessionId) query.set("sessionId", sessionId);
  if (taskId) query.set("taskId", taskId);
  const suffix = query.toString();
  redirect(suffix ? `/schedule/focus?${suffix}` : "/schedule/focus");
}
