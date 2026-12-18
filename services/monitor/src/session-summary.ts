import type { SessionSummaryResponseSchema } from "@my-wife/contracts";
import type { MonitorDeps } from "./monitoring";

type Summary = Extract<(typeof SessionSummaryResponseSchema)["_output"], { ok: true }>["data"];
type LogEntry = Summary["log"][number];

/**
 * The summary of one monitoring session: the distraction count (hard-signal tickets), the fault
 * points read from rules, and the log, oldest first. Every message is a locale key with
 * parameters. `readSessionFaults` throwing means the points are unknown: the caller answers
 * "unavailable" and never a guessed number.
 */
export async function summarizeSession(
  deps: MonitorDeps,
  userId: string,
  sessionId: string,
  readSessionFaults: (userId: string, sessionId: string) => Promise<readonly { points: number }[]>,
): Promise<Summary | undefined> {
  const session = deps.state.sessions.get(userId, sessionId);
  if (!session) return undefined;
  const log: LogEntry[] = [
    {
      at: session.startedAt,
      kind: "session_started",
      messageKey: "monitor.log.session_started",
      params: {},
    },
  ];
  const tickets = deps.state.tickets
    .all()
    .filter((t) => t.userId === userId && t.sessionId === sessionId);
  for (const t of tickets) {
    log.push({
      at: t.occurredAt,
      kind: "distraction",
      messageKey: `monitor.log.distraction.${t.signal}`,
      params: { signal: t.signal },
    });
    if (t.answeredAt !== undefined) {
      log.push({
        at: t.answeredAt,
        kind: "reason_given",
        messageKey: "monitor.log.reason_given",
        params: { reasonKind: t.reasonKind ?? "other" },
      });
    }
  }
  for (const n of deps.state.nudges.all()) {
    if (n.userId !== userId || n.sessionId !== sessionId) continue;
    log.push({
      at: n.createdAt,
      kind: "nudge",
      messageKey: `monitor.log.nudge.${n.signal}`,
      params: { signal: n.signal },
    });
  }
  for (const b of deps.state.breaks.all()) {
    if (b.userId !== userId || b.sessionId !== sessionId) continue;
    log.push({
      at: b.startedAt,
      kind: "break_started",
      messageKey: "monitor.log.break_started",
      params: { breakKind: b.kind },
    });
    if (b.endedAt !== null) {
      log.push({
        at: b.endedAt,
        kind: "break_ended",
        messageKey: "monitor.log.break_ended",
        params: { breakKind: b.kind },
      });
    }
  }
  if (session.endedAt !== null) {
    log.push({
      at: session.endedAt,
      kind: "session_ended",
      messageKey: "monitor.log.session_ended",
      params: {},
    });
  }
  // Stable sort: events at the same instant keep the order they were added in.
  log.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const faults = await readSessionFaults(userId, sessionId);
  return {
    sessionId,
    distractionCount: tickets.length,
    faultPoints: faults.reduce((sum, f) => sum + f.points, 0),
    log,
  };
}
