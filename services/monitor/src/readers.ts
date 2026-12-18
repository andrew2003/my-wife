/**
 * What `monitor` asks other services. Both readers throw when there is no answer: a fault is never
 * judged by default values or guessed session state while a service of ours is down.
 */
import type { SettingKey } from "@my-wife/contracts";

/** What `schedule` says about a focus session now. */
export type FocusSessionStatus = "running" | "paused" | "over";

/** A URL, or a way to get it once the service listens (dev runner). */
type ServiceUrl = string | (() => string);

const urlOf = (url: ServiceUrl) => (typeof url === "function" ? url() : url);

/** How long a question to another service may take; a technical limit. */
const TIMEOUT_MS = 5_000;

type Reply<T> = { ok?: boolean; data?: T; error?: { code?: string } };

async function ask<T>(fetchFn: typeof fetch, url: string, userId: string) {
  const res = await fetchFn(url, {
    headers: { "x-user-id": userId },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: res.status, body: (await res.json()) as Reply<T> };
}

/** The user's effective settings from identity (`GET /settings`). */
export function createSettingsReader(identityUrl: ServiceUrl, fetchFn: typeof fetch = fetch) {
  return async (userId: string): Promise<Partial<Record<SettingKey, unknown>>> => {
    const url = `${urlOf(identityUrl)}/settings`;
    const { status, body } = await ask<{ values?: Partial<Record<SettingKey, unknown>> }>(
      fetchFn,
      url,
      userId,
    );
    if (!body.ok || !body.data?.values) throw new Error(`settings unavailable: ${status}`);
    return body.data.values;
  };
}

type ScheduleSession = { endedAt: string | null; monitoringPaused: boolean; phase: string };

/** The state of a focus session from schedule (`GET /sessions/:id`). */
export function createFocusSessionReader(scheduleUrl: ServiceUrl, fetchFn: typeof fetch = fetch) {
  return async (userId: string, sessionId: string): Promise<FocusSessionStatus> => {
    const url = `${urlOf(scheduleUrl)}/sessions/${encodeURIComponent(sessionId)}`;
    const { status, body } = await ask<{ session?: ScheduleSession }>(fetchFn, url, userId);
    // Schedule no longer has it (a restart): only its own answer counts, not any 404.
    if (status === 404 && body.error?.code === "schedule.session_not_found") return "over";
    const s = body.data?.session;
    if (!body.ok || !s) throw new Error(`focus session unavailable: ${status}`);
    if (s.endedAt !== null) return "over";
    return s.monitoringPaused || s.phase !== "work" ? "paused" : "running";
  };
}

/** The faults of one focus session from rules (`GET /faults?sessionId=`). */
export function createSessionFaultsReader(rulesUrl: ServiceUrl, fetchFn: typeof fetch = fetch) {
  return async (userId: string, sessionId: string): Promise<{ points: number }[]> => {
    const url = `${urlOf(rulesUrl)}/faults?sessionId=${encodeURIComponent(sessionId)}`;
    const { status, body } = await ask<{ faults?: { points: number }[] }>(fetchFn, url, userId);
    if (!body.ok || !body.data?.faults) throw new Error(`faults unavailable: ${status}`);
    return body.data.faults;
  };
}
