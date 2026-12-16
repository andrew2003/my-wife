import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The focus session screen lives at `/monitor` until it moves to this path. */
export default async function FocusPage({
  searchParams,
}: {
  searchParams: Promise<{ taskId?: string }>;
}) {
  const { taskId } = await searchParams;
  if (taskId) redirect(`/monitor?taskId=${encodeURIComponent(taskId)}`);
  redirect("/monitor");
}
