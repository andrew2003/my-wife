/**
 * The monitoring side of a focus session. The web app knows only the `schedule` session, so the
 * monitoring session carries the same id and follows the session events (ADR 0087).
 */
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";
import {
  endLostSession,
  endMonitoring,
  endStoredBreaks,
  openBreaks,
  recordSessionOpened,
  type Break,
  type MonitorDeps,
  type MonitoringSession,
} from "./monitoring";

const MINUTE_MS = 60_000;

const envelope = (deps: MonitorDeps, id: string, type: string, userId: string, payload: unknown) =>
  ({
    id,
    type,
    occurredAt: deps.now().toISOString(),
    userId,
    schemaVersion: 1,
    payload,
  }) as EventEnvelope;

/** Only one session per user is active, so the newer focus session replaces an older one. */
async function onStarted(deps: MonitorDeps, userId: string, p: EventPayload<"session.started">) {
  if (deps.state.sessions.get(userId, p.sessionId)) return;
  const previous = deps.state.sessions.activeForUser(userId);
  const session: MonitoringSession = {
    id: p.sessionId,
    userId,
    taskId: p.taskId,
    profile: p.monitoringProfile ?? "none",
    deviceId: "schedule",
    startedAt: p.startedAt,
    endedAt: null,
    lastHeartbeatAt: p.startedAt,
    awaitingHeartbeat: true,
    followsSchedule: true,
  };
  deps.state.sessions.add(session);
  recordSessionOpened(deps, session);
  if (previous) await endMonitoring(deps, userId, previous.id);
  await deps.publish(
    envelope(deps, `monitor-session-started-${p.sessionId}`, "monitor.session_started", userId, {
      sessionId: p.sessionId,
      taskId: p.taskId,
    }),
  );
}

async function announceBreakEnd(deps: MonitorDeps, b: Break) {
  await deps.publish(
    envelope(deps, `break-ended-${b.id}`, "break.ended", b.userId, { sessionId: b.sessionId }),
  );
}

async function onPaused(deps: MonitorDeps, userId: string, p: EventPayload<"session.paused">) {
  const s = deps.state.sessions.get(userId, p.sessionId);
  // A session lost in a restart is unknown here; its restored tickets still respect the pause.
  if (s && s.endedAt !== null) return;
  const id = `schedule-${p.sessionId}-${p.pausedAt}`;
  if (deps.state.breaks.all().some((b) => b.id === id)) return;
  // Delivered after its own resume: it must not switch monitoring off again.
  if (s?.resumedAt && Date.parse(p.pausedAt) < Date.parse(s.resumedAt)) return;
  // An earlier pause that nobody resumed ran out at its longest length.
  const ranOut = openBreaks(deps, p.sessionId).filter((b) => b.kind === "schedule");
  for (const b of ranOut) {
    b.endedAt = b.allowedUntil;
    deps.state.breaks.save(b);
  }
  // Stored before publishing: a failed announcement must not leave the user monitored.
  deps.state.breaks.add({
    id,
    userId,
    sessionId: p.sessionId,
    kind: "schedule",
    startedAt: p.pausedAt,
    allowedUntil: p.resumeBy,
    endedAt: null,
  });
  for (const b of ranOut) await announceBreakEnd(deps, b);
  await deps.publish(
    envelope(deps, `break-started-${id}`, "break.started", userId, {
      sessionId: p.sessionId,
      maxMinutes: Math.max(
        1,
        Math.ceil((Date.parse(p.resumeBy) - Date.parse(p.pausedAt)) / MINUTE_MS),
      ),
    }),
  );
}

async function onResumed(deps: MonitorDeps, userId: string, p: EventPayload<"session.resumed">) {
  const s = deps.state.sessions.get(userId, p.sessionId);
  // Only a pause the resume can belong to: a late resume of an earlier one ends no newer pause.
  const belongs = (open: Break) =>
    open.kind === "schedule" && Date.parse(open.startedAt) <= Date.parse(p.resumedAt);
  if (!s) {
    await endStoredBreaks(deps, userId, p.sessionId, p.resumedAt, belongs);
    return;
  }
  if (s.endedAt !== null) return;
  s.resumedAt = p.resumedAt;
  // The resume is a sign of life: absence counts from here.
  if (Date.parse(p.resumedAt) > Date.parse(s.lastHeartbeatAt)) s.lastHeartbeatAt = p.resumedAt;
  const b = openBreaks(deps, s.id).find(belongs);
  if (!b) return;
  b.endedAt = p.resumedAt;
  deps.state.breaks.save(b);
  await announceBreakEnd(deps, b);
}

/** A stop publishes no resume, so the end of the session also ends every pause and break. */
async function onEnded(deps: MonitorDeps, userId: string, p: EventPayload<"session.ended">) {
  if (!deps.state.sessions.get(userId, p.sessionId)) {
    await endLostSession(deps, userId, p.sessionId, p.endedAt);
    return;
  }
  for (const b of openBreaks(deps, p.sessionId)) {
    b.endedAt = Date.parse(b.allowedUntil) < Date.parse(p.endedAt) ? b.allowedUntil : p.endedAt;
    deps.state.breaks.save(b);
    await announceBreakEnd(deps, b);
  }
  await endMonitoring(deps, userId, p.sessionId);
}

/** Consumer of the `session.*` events of `schedule`; safe on redelivery. */
export async function followScheduleSession(
  deps: MonitorDeps,
  event: EventEnvelope,
): Promise<void> {
  const { userId, payload } = event;
  if (!userId) return;
  switch (event.type) {
    case "session.started":
      return onStarted(deps, userId, payload as EventPayload<"session.started">);
    case "session.paused":
      return onPaused(deps, userId, payload as EventPayload<"session.paused">);
    case "session.resumed":
      return onResumed(deps, userId, payload as EventPayload<"session.resumed">);
    case "session.ended":
      return onEnded(deps, userId, payload as EventPayload<"session.ended">);
  }
}
