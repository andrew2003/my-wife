import type { SessionSummaryResponseSchema } from "@my-wife/contracts";
import type { MonitorDeps } from "./monitoring";
import type { SessionOutcome } from "./readers";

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
  readSessionFaults: NonNullable<MonitorDeps["readSessionFaults"]>,
): Promise<Summary | undefined> {
  const session = deps.state.sessions.get(userId, sessionId);
  if (!session) return undefined;
  const faults = await readSessionFaults(userId, sessionId);
  const pointsOf = (signalRef: string) =>
    faults.filter((f) => f.signalRef === signalRef).reduce((sum, f) => sum + f.points, 0);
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
        faultPoints: pointsOf(t.signalRef),
      });
    }
    if (t.state === "expired" && t.expiredAt !== undefined) {
      log.push({
        at: t.expiredAt,
        kind: "silence",
        messageKey: "monitor.log.silence",
        params: { signal: t.signal },
        faultPoints: pointsOf(t.signalRef),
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
  const outcome = await readOutcome(deps, userId, sessionId);
  const end = endEntry(session.endedAt, outcome);
  if (end) log.push(end);
  // Stable sort: events at the same instant keep the order they were added in.
  log.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return {
    sessionId,
    distractionCount: tickets.length,
    faultPoints: faults.reduce((sum, f) => sum + f.points, 0),
    log,
  };
}

/** Schedule's word on the end; unknown (not wired, not reachable) is not an error here. */
async function readOutcome(deps: MonitorDeps, userId: string, sessionId: string) {
  if (!deps.readSessionOutcome) return undefined;
  try {
    return await deps.readSessionOutcome(userId, sessionId);
  } catch {
    return undefined;
  }
}

/**
 * The entry for the end of the session. A session that ran to its planned end is a finished
 * pomodoro (the last of the block: all pomodoros), also when leave was asked in its break and
 * schedule kept the reason. An earlier end is a stop with its reason, or else "early", unless
 * schedule marks it as not finished early (a forced carry, or a stop with no reason while the task
 * stayed open): then it only ended.
 */
function endEntry(monitorEndedAt: string | null, outcome: SessionOutcome | undefined) {
  const at = outcome?.endedAt ?? monitorEndedAt;
  if (at === null) return undefined;
  const entry = (kind: LogEntry["kind"], params: LogEntry["params"] = {}): LogEntry => ({
    at,
    kind,
    messageKey: `monitor.log.${kind}`,
    params,
  });
  if (!outcome || outcome.endedAt === null) return entry("session_ended");
  if (Date.parse(outcome.endedAt) < Date.parse(outcome.plannedEndAt)) {
    if (outcome.endedByCarryOver) return entry("session_ended");
    return outcome.stopReason === null
      ? entry("finished_early")
      : entry("stopped_with_reason", { reasonKind: outcome.stopReason });
  }
  const places = { pomodoroIndex: outcome.pomodoroIndex, pomodoroCount: outcome.pomodoroCount };
  return outcome.pomodoroIndex >= outcome.pomodoroCount
    ? entry("all_pomodoros_finished", places)
    : entry("pomodoro_finished", places);
}
