import { SETTINGS } from "@my-wife/contracts";
import { FocusSessionScreen } from "../../../components/focus-session-screen";
import { getRequestContext } from "../../../lib/request-context";

export const dynamic = "force-dynamic";

/** The focus session screen: `?taskId=` names the block, `?sessionId=` a session to reopen. */
export default async function FocusPage({
  searchParams,
}: {
  searchParams: Promise<{ sessionId?: string; taskId?: string }>;
}) {
  const { locale } = await getRequestContext();
  const { sessionId, taskId } = await searchParams;
  return (
    <FocusSessionScreen
      locale={locale}
      sessionId={sessionId ?? ""}
      taskId={taskId}
      // The heartbeat interval is a registry default until the web reads the setting itself.
      heartbeatEverySeconds={SETTINGS["monitor.heartbeat_interval_seconds"].default}
      forcedDelegate={process.env.CAMERA_ANALYSIS_DELEGATE}
    />
  );
}
