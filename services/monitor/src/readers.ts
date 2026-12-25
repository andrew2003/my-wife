/**
 * What `monitor` asks other services. Both readers throw when there is no answer: a fault is never
 * judged by default values or guessed session state while a service of ours is down.
 */
import { SETTINGS, type SettingKey, type SupervisionLevel } from "@my-wife/contracts";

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

/** Saves an accepted supervision level as the user's own setting (`PUT /settings` in identity). */
export function createSupervisionLevelWriter(
  identityUrl: ServiceUrl,
  fetchFn: typeof fetch = fetch,
) {
  return async (userId: string, level: SupervisionLevel): Promise<void> => {
    const res = await fetchFn(`${urlOf(identityUrl)}/settings`, {
      method: "PUT",
      headers: { "x-user-id": userId, "content-type": "application/json" },
      body: JSON.stringify({ key: "monitor.supervision_level", value: level }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json()) as Reply<unknown>;
    if (!body.ok) throw new Error(`supervision level not saved: ${res.status}`);
  };
}

/** How a focus session ended, as `schedule` reports it (ADR 0095). */
export interface SessionOutcome {
  endedAt: string | null;
  plannedEndAt: string;
  pomodoroIndex: number;
  pomodoroCount: number;
  stopReason: string | null;
  /** The day-end job or a carry-over answer ended it, not the user (ADR 0162). */
  endedByCarryOver?: boolean;
}

/** `schedule` answered that it does not have the session, so it cannot say when it ended. */
export class SessionUnknownError extends Error {
  constructor() {
    super("session unknown to schedule");
  }
}

/**
 * The end of a focus session from schedule (`GET /sessions/:id`); throws when there is no answer,
 * and `SessionUnknownError` when schedule does not have the session.
 */
export function createSessionOutcomeReader(scheduleUrl: ServiceUrl, fetchFn: typeof fetch = fetch) {
  return async (userId: string, sessionId: string): Promise<SessionOutcome> => {
    const url = `${urlOf(scheduleUrl)}/sessions/${encodeURIComponent(sessionId)}`;
    const { status, body } = await ask<{ session?: SessionOutcome }>(fetchFn, url, userId);
    if (status === 404 && body.error?.code === "schedule.session_not_found") {
      throw new SessionUnknownError();
    }
    const s = body.data?.session;
    if (!body.ok || !s) throw new Error(`session outcome unavailable: ${status}`);
    return {
      endedAt: s.endedAt,
      plannedEndAt: s.plannedEndAt,
      pomodoroIndex: s.pomodoroIndex,
      pomodoroCount: s.pomodoroCount,
      stopReason: s.stopReason ?? null,
      ...(s.endedByCarryOver ? { endedByCarryOver: true } : {}),
    };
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
  return async (
    userId: string,
    sessionId: string,
  ): Promise<{ points: number; signalRef?: string }[]> => {
    const url = `${urlOf(rulesUrl)}/faults?sessionId=${encodeURIComponent(sessionId)}`;
    const { status, body } = await ask<{ faults?: { points: number; signalRef?: string }[] }>(
      fetchFn,
      url,
      userId,
    );
    if (!body.ok || !body.data?.faults) throw new Error(`faults unavailable: ${status}`);
    return body.data.faults;
  };
}

/** What the late-start check needs to know about an account before it judges a block. */
export interface AccountStanding {
  /** The identity account state (`onboarding`, `active`, ...). */
  state: string;
  /** The open cycle holds a signed commitment. */
  commitmentSigned: boolean;
}

/**
 * The standing of an account: its state from identity (`GET /onboarding/progress`) and whether the
 * open cycle has a signed contract from rules (`GET /contracts/status`). Throws when either has no
 * answer, so a fault is never judged on a guess.
 */
export function createAccountStandingReader(
  identityUrl: ServiceUrl,
  rulesUrl: ServiceUrl,
  fetchFn: typeof fetch = fetch,
) {
  return async (userId: string): Promise<AccountStanding> => {
    const progress = await ask<{ state?: string }>(
      fetchFn,
      `${urlOf(identityUrl)}/onboarding/progress`,
      userId,
    );
    const state = progress.body.data?.state;
    if (!progress.body.ok || !state)
      throw new Error(`account state unavailable: ${progress.status}`);
    const contract = await ask<{ contractId?: string | null } | null>(
      fetchFn,
      `${urlOf(rulesUrl)}/contracts/status`,
      userId,
    );
    if (!contract.body.ok || contract.body.data === undefined) {
      throw new Error(`contract status unavailable: ${contract.status}`);
    }
    return { state, commitmentSigned: Boolean(contract.body.data?.contractId) };
  };
}

type DayBlockReply = {
  date?: string;
  dayOff?: boolean;
  blocks?: {
    id: string;
    name?: string;
    monitored: boolean;
    occurrence: { state: string; startsAt: string; endsAt: string };
  }[];
};

/** The local calendar day (`YYYY-MM-DD`) of an instant in a time zone. */
function localDay(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Monitored blocks that have started and not ended, for each user, read from the timetable of
 * schedule (`GET /timetable-rows/day/:date`) for the user's local day. The block id carries the
 * date because one timetable row repeats every week. Throws when schedule has no answer.
 */
export function createMonitoredBlocksReader(opts: {
  scheduleUrl: ServiceUrl;
  /** The users to check; the caller owns where they come from. */
  listUserIds: () => Promise<readonly string[]>;
  readSettings: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  fetchFn?: typeof fetch;
}) {
  return async (now: Date) => {
    const out: {
      blockId: string;
      userId: string;
      title?: string;
      startsAt: string;
      endsAt: string;
      dayOff: boolean;
      leaveGranted: boolean;
    }[] = [];
    for (const userId of await opts.listUserIds()) {
      const zone = (await opts.readSettings(userId))["calendar.time_zone"];
      const date = localDay(
        now,
        typeof zone === "string" && zone
          ? zone
          : (SETTINGS["calendar.time_zone"].default as string),
      );
      const { status, body } = await ask<DayBlockReply>(
        opts.fetchFn ?? fetch,
        `${urlOf(opts.scheduleUrl)}/timetable-rows/day/${date}`,
        userId,
      );
      if (!body.ok || !body.data?.blocks) throw new Error(`timetable unavailable: ${status}`);
      for (const b of body.data.blocks) {
        const { startsAt, endsAt, state } = b.occurrence;
        if (!b.monitored || Date.parse(startsAt) > now.getTime()) continue;
        if (Date.parse(endsAt) <= now.getTime()) continue;
        out.push({
          blockId: `${b.id}:${date}`,
          userId,
          ...(b.name ? { title: b.name } : {}),
          startsAt,
          endsAt,
          dayOff: body.data.dayOff === true,
          leaveGranted: state === "leave_granted",
        });
      }
    }
    return out;
  };
}

/**
 * The ids of the active accounts from identity (`GET /internal/users`), for the late-start check.
 * The marker header tells identity the caller is a service; the gateway never sends it. Throws when
 * identity has no answer, so no user is silently skipped.
 */
export function createUserIdsReader(identityUrl: ServiceUrl, fetchFn: typeof fetch = fetch) {
  return async (): Promise<readonly string[]> => {
    const res = await fetchFn(`${urlOf(identityUrl)}/internal/users`, {
      headers: { "x-internal-service": "monitor" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json()) as Reply<{ userIds?: string[] }>;
    if (!body.ok || !body.data?.userIds) throw new Error(`user list unavailable: ${res.status}`);
    return body.data.userIds;
  };
}
