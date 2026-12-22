import { randomUUID } from "node:crypto";
import { fetchWithPolicy } from "@my-wife/service-kit";
import type { ChannelKind, Locale, MessageRef, OutboundMessage } from "@my-wife/contracts";
import type { ChannelService, PhotoHandoff } from "../channels/channel-service";

/** schedule owns the photo window: it answers whether the photo counts as the wake proof. */
export interface ScheduleWakePort {
  reportPhoto(
    userId: string,
    challengeId: string,
    sentAt: string,
  ): Promise<{ accepted: boolean; challengeKey: string }>;
  /**
   * A photo was lost on our side: the challenge waits for another one. `sentAt` is given when
   * schedule could not be told about the photo at all.
   */
  reportFailure(userId: string, challengeId: string, sentAt?: string): Promise<void>;
}

/** ai grades the photo (`GradePhotoRequest`); the result comes back as `ai.photo_graded`. */
export interface AiWakePort {
  gradePhoto(
    userId: string,
    request: { challengeId: string; challengeKey: string; imageBase64: string },
  ): Promise<void>;
}

/**
 * `onPhoto` for the channel service. A photo goes to ai only when schedule accepts it (inside the
 * window); otherwise schedule has already answered in plain words. The bytes are wiped in every
 * outcome and are never stored or logged.
 */
export function createWakePhotoHandler(deps: { schedule: ScheduleWakePort; ai: AiWakePort }) {
  return async (photo: PhotoHandoff): Promise<void> => {
    try {
      if (!photo.challengeId) return;
      let verdict: { accepted: boolean; challengeKey: string };
      try {
        verdict = await deps.schedule.reportPhoto(photo.userId, photo.challengeId, photo.sentAt);
      } catch (error) {
        await deps.schedule.reportFailure(photo.userId, photo.challengeId, photo.sentAt);
        throw error;
      }
      if (!verdict.accepted) return;
      // The download failed: our side lost the proof, so the user is asked to send it again.
      if (photo.bytes.length === 0) {
        await deps.schedule.reportFailure(photo.userId, photo.challengeId);
        return;
      }
      try {
        await deps.ai.gradePhoto(photo.userId, {
          challengeId: photo.challengeId,
          challengeKey: verdict.challengeKey,
          imageBase64: Buffer.from(photo.bytes).toString("base64"),
        });
      } catch (error) {
        await deps.schedule.reportFailure(photo.userId, photo.challengeId);
        throw error;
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
  idempotent = false,
): Promise<unknown> {
  const res = await fetchWithPolicy(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": userId },
      body: JSON.stringify(body),
    },
    { idempotent },
  );
  if (!res.ok) throw new Error(`request failed with status ${res.status}`);
  return res.json();
}

/** Internal REST clients; base URLs come from configuration. */
export function createWakeRestClients(urls: { schedule: string; ai: string }): {
  schedule: ScheduleWakePort;
  ai: AiWakePort;
} {
  return {
    schedule: {
      reportPhoto: async (userId, challengeId, sentAt) => {
        const json = (await postJson(`${urls.schedule}/wake/photos`, userId, {
          challengeId,
          sentAt,
        })) as { data: { accepted: boolean; challengeKey: string } };
        return json.data;
      },
      reportFailure: async (userId, challengeId, sentAt) => {
        const body = { challengeId, ...(sentAt ? { sentAt } : {}) };
        await postJson(`${urls.schedule}/wake/photos/failed`, userId, body, true);
      },
    },
    ai: {
      gradePhoto: async (userId, request) => {
        await postJson(`${urls.ai}/wake/challenges/${request.challengeId}/photo`, userId, {
          imageBase64: request.imageBase64,
        });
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
}): (photo: PhotoHandoff) => Promise<void> {
  return (photo) =>
    createWakePhotoHandler(
      createWakeRestClients({ schedule: urls.scheduleUrl(), ai: urls.aiUrl() }),
    )(photo);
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
