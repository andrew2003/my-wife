import { randomUUID } from "node:crypto";
import { fetchWithPolicy, type FetchPolicy } from "@my-wife/service-kit";
import type { ChannelKind, Locale, MessageRef, OutboundMessage } from "@my-wife/contracts";
import type { ChannelService, PhotoHandoff } from "../channels/channel-service";

/** schedule owns the photo window: it answers whether the photo counts as the wake proof. */
export interface ScheduleWakePort {
  /** Null: the challenge already has its grade, so there is nothing to hand over. */
  reportPhoto(
    userId: string,
    challengeId: string,
    sentAt: string,
  ): Promise<{ accepted: boolean; challengeKey: string } | null>;
  /**
   * A photo was lost on our side: the challenge waits for another one. `sentAt` is given when
   * schedule could not be told about the photo at all. `released` means schedule took the photo
   * back and asked the user for another one.
   */
  reportFailure(
    userId: string,
    challengeId: string,
    sentAt?: string,
  ): Promise<void | { released: boolean }>;
}

/** What ai does next; `button_check_in` means it takes no further photo of this challenge. */
export type GradeNext = "done" | "retake" | "button_check_in";

/** ai grades the photo (`GradePhotoRequest`); the result comes back as `ai.photo_graded`. */
export interface AiWakePort {
  gradePhoto(
    userId: string,
    request: { challengeId: string; challengeKey: string; imageBase64: string },
  ): Promise<void | GradeNext>;
}

export type AiRefusal = "consent_required" | "limit_reached";

/** ai is up and will not grade this photo, for a reason on the user's side. */
export class AiRefusedError extends Error {
  constructor(readonly reason: AiRefusal) {
    super(`ai refused the photo: ${reason}`);
  }
}

/** A failed hand-off for which schedule already asked the user to send the photo again. */
export class UserToldError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "wake photo hand-off failed", { cause });
  }
}

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: unknown,
  ) {
    super(`request failed with status ${status}`);
  }
}

const REFUSAL_MESSAGES: Record<AiRefusal, MessageRef> = {
  consent_required: { key: "routine.wake_photo_consent_off", params: {} },
  limit_reached: { key: "routine.wake_photo_limit", params: {} },
};

/** Waits between the attempts to tell schedule about a lost photo (transport, not a setting). */
const LOST_PHOTO_RETRY_MS = [5_000, 30_000, 120_000, 600_000];

interface LostPhoto {
  userId: string;
  sentAt: string;
  attempt: number;
  timer?: NodeJS.Timeout;
}

/**
 * `onPhoto` for the channel service. A photo goes to ai only when schedule accepts it (inside the
 * window); otherwise schedule has already answered in plain words. The bytes are wiped in every
 * outcome and are never stored or logged.
 *
 * The photo is released only when our side lost it. When ai refuses it for a reason of the user,
 * the returned message says so. An error means the photo did not get through; unless it is a
 * `UserToldError`, the caller asks the user to send it again.
 */
export function createWakePhotoHandler(deps: { schedule: ScheduleWakePort; ai: AiWakePort }) {
  /** Lost photos schedule has not heard of yet, by challenge. In memory only. */
  const unreported = new Map<string, LostPhoto>();

  const forget = (challengeId: string): LostPhoto | undefined => {
    const lost = unreported.get(challengeId);
    clearTimeout(lost?.timer);
    unreported.delete(challengeId);
    return lost;
  };

  const remember = (challengeId: string, lost: LostPhoto): void => {
    forget(challengeId);
    const delay = LOST_PHOTO_RETRY_MS[lost.attempt];
    const timer =
      delay === undefined
        ? undefined
        : setTimeout(() => {
            forget(challengeId);
            const next = { ...lost, attempt: lost.attempt + 1 };
            void release(challengeId, next, lost.sentAt);
          }, delay);
    timer?.unref();
    unreported.set(challengeId, { ...lost, ...(timer ? { timer } : {}) });
  };

  /** `told`: schedule asked for another photo. `unreachable`: it does not know yet. */
  async function release(
    challengeId: string,
    lost: LostPhoto,
    sentAt?: string,
  ): Promise<"told" | "unchanged" | "unreachable"> {
    try {
      const res = await deps.schedule.reportFailure(lost.userId, challengeId, sentAt);
      return res && !res.released ? "unchanged" : "told";
    } catch (error) {
      // A 4xx is schedule's final answer; anything else is worth another try.
      if (!(error instanceof RequestError && error.status < 500)) remember(challengeId, lost);
      return "unreachable";
    }
  }

  return async (photo: PhotoHandoff): Promise<MessageRef | undefined> => {
    try {
      const { userId, challengeId, sentAt } = photo;
      if (!challengeId) return;
      const lost = { userId, sentAt, attempt: 0 };
      // The send time of an earlier lost photo must reach schedule before this photo does.
      const earlier = forget(challengeId);
      if (earlier) await release(challengeId, earlier, earlier.sentAt);
      let verdict: { accepted: boolean; challengeKey: string } | null;
      try {
        verdict = await deps.schedule.reportPhoto(userId, challengeId, sentAt);
      } catch (error) {
        const outcome = await release(challengeId, lost, sentAt);
        throw outcome === "told" ? new UserToldError(error) : error;
      }
      if (!verdict?.accepted) return;
      // The download failed: our side lost the proof, so the user is asked to send it again.
      if (photo.bytes.length === 0) {
        if ((await release(challengeId, lost)) === "unreachable") {
          throw new Error("could not download the photo or tell schedule");
        }
        return;
      }
      try {
        const next = await deps.ai.gradePhoto(userId, {
          challengeId,
          challengeKey: verdict.challengeKey,
          imageBase64: Buffer.from(photo.bytes).toString("base64"),
        });
        return next === "button_check_in" ? REFUSAL_MESSAGES.limit_reached : undefined;
      } catch (error) {
        // Not a failure of ours: releasing it would excuse the morning.
        if (error instanceof AiRefusedError) return REFUSAL_MESSAGES[error.reason];
        const outcome = await release(challengeId, lost);
        throw outcome === "unreachable" ? error : new UserToldError(error);
      }
    } finally {
      photo.bytes.fill(0);
    }
  };
}

async function postJson(
  url: string,
  userId: string,
  body: unknown,
  policy: FetchPolicy = {},
): Promise<unknown> {
  const res = await fetchWithPolicy(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": userId },
      body: JSON.stringify(body),
    },
    policy,
  );
  if (!res.ok) {
    const failure = (await res.json().catch(() => null)) as { error?: unknown } | null;
    throw new RequestError(res.status, failure?.error);
  }
  return res.json();
}

/**
 * Longer than ai may take (its consent check and the model call), so a photo is never released
 * while its grade is still on the way.
 */
const AI_GRADE_WAIT_MS = 30_000;

/** ai's answers that are about the user, not about ai being unavailable. */
const AI_REFUSALS: Record<string, AiRefusal> = {
  "403:consent_required": "consent_required",
  // ai closes a challenge after the last unclear photo it takes.
  "409:already_graded": "limit_reached",
};

/** Internal REST clients; base URLs come from configuration. */
export function createWakeRestClients(urls: { schedule: string; ai: string }): {
  schedule: ScheduleWakePort;
  ai: AiWakePort;
} {
  return {
    schedule: {
      reportPhoto: async (userId, challengeId, sentAt) => {
        try {
          const json = (await postJson(`${urls.schedule}/wake/photos`, userId, {
            challengeId,
            sentAt,
          })) as { data: { accepted: boolean; challengeKey: string } };
          return json.data;
        } catch (error) {
          if (error instanceof RequestError && error.status === 409) return null;
          throw error;
        }
      },
      reportFailure: async (userId, challengeId, sentAt) => {
        const body = { challengeId, ...(sentAt ? { sentAt } : {}) };
        const url = `${urls.schedule}/wake/photos/failed`;
        const json = (await postJson(url, userId, body, { idempotent: true })) as {
          data: { released: boolean };
        };
        return json.data;
      },
    },
    ai: {
      gradePhoto: async (userId, request) => {
        const url = `${urls.ai}/wake/challenges/${request.challengeId}/photo`;
        try {
          const json = (await postJson(
            url,
            userId,
            { imageBase64: request.imageBase64 },
            { timeoutMs: AI_GRADE_WAIT_MS },
          )) as { data?: { next?: GradeNext } };
          return json.data?.next;
        } catch (error) {
          if (!(error instanceof RequestError)) throw error;
          const reason = AI_REFUSALS[`${error.status}:${String(error.code)}`];
          throw reason ? new AiRefusedError(reason) : error;
        }
      },
    },
  };
}

/**
 * Ports for schedule's `sendPhotoRequest` and `sendReply`, on top of the shared adapter
 * interface. Messages go to the first channel the user is linked to.
 */
export function createScheduleChatPorts(opts: {
  service: ChannelService;
  channels: ChannelKind[];
  locale: Locale;
  now: () => Date;
}) {
  const pick = async (userId: string): Promise<ChannelKind> => {
    for (const kind of opts.channels) {
      if (await opts.service.isLinked(userId, kind)) return kind;
    }
    throw new Error("user is not linked to any channel");
  };
  const build = (message: MessageRef, isWakeUp: boolean): OutboundMessage => ({
    id: randomUUID(),
    class: "timed",
    message,
    locale: opts.locale,
    sourceService: "schedule",
    isWakeUp,
    createdAt: opts.now().toISOString(),
  });
  return {
    sendPhotoRequest: async (userId: string, message: MessageRef, challengeId: string) =>
      opts.service.requestPhoto(userId, await pick(userId), build(message, true), challengeId),
    sendReply: async (userId: string, message: MessageRef) =>
      opts.service.deliver(userId, await pick(userId), build(message, false)),
  };
}

/** The photo handler of the deployed service: schedule judges the window, then ai grades. */
export function createDeployedWakePhotos(urls: {
  scheduleUrl: () => string;
  aiUrl: () => string;
}): (photo: PhotoHandoff) => Promise<MessageRef | undefined> {
  // One handler for all photos: it remembers the lost ones. The URLs are read per request.
  return createWakePhotoHandler(
    createWakeRestClients({
      get schedule() {
        return urls.scheduleUrl();
      },
      get ai() {
        return urls.aiUrl();
      },
    }),
  );
}

/**
 * The open wake challenge of today, as schedule holds it: notify's own note of a photo request is
 * in memory and is gone after a restart. The base URL is read per photo.
 */
export function createDeployedWakeLookup(urls: {
  scheduleUrl: () => string;
}): (userId: string) => Promise<string | null> {
  return async (userId) => {
    const res = await fetchWithPolicy(
      `${urls.scheduleUrl()}/wake/today`,
      { headers: { "x-user-id": userId } },
      { idempotent: true },
    );
    if (!res.ok) throw new Error(`schedule gave no wake challenge: ${res.status}`);
    const { data } = (await res.json()) as {
      data: { wake: { challengeId: string; state: string } | null };
    };
    return data.wake && data.wake.state !== "graded" ? data.wake.challengeId : null;
  };
}
