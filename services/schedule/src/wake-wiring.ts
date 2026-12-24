/**
 * The wake photo path of the deployed service: ai makes the challenge, notify talks to the user,
 * and the grade comes back over the bus. `main.ts` and the cross-service test wire it.
 */
import { IdSchema, MessageRefSchema, parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { fetchWithPolicy, subject } from "@my-wife/service-kit";
import { SCHEDULE_QUEUE_GROUP, type SubscribeLike } from "./onboarding-consumer";
import type { GeneratedChallenge, MessageRef, WakeMessage } from "./wake";

const PHOTO_GRADED_SUBJECT = "ai.photo_graded";
const AI_CHALLENGE_PREFIX = "ai.wake.challenge.";
/** The same requests under the keys that the chat and the web render. */
const CHALLENGE_PREFIX = "routine.wake_challenge.";

function postAs(userId: string, url: string, body?: unknown): Promise<Response> {
  return fetchWithPolicy(url, {
    method: "POST",
    headers: {
      "x-user-id": userId,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Base URLs are read per request, so services that start later can be named. */
export function createWakePorts(urls: { aiUrl: () => string; notifyUrl: () => string }) {
  const tell = async (userId: string, path: string, body: unknown): Promise<void> => {
    const res = await postAs(userId, `${urls.notifyUrl()}/internal/wake/${path}`, body);
    if (!res.ok) throw new Error(`notify refused the wake message: ${res.status}`);
  };
  return {
    generateWakeChallenge: async (
      userId: string,
      _now?: Date,
      acceptUntil?: Date,
    ): Promise<GeneratedChallenge | "refused" | null> => {
      const res = await postAs(
        userId,
        `${urls.aiUrl()}/wake/challenges`,
        acceptUntil && { acceptUntil: acceptUntil.toISOString() },
      );
      // ai refuses without the `wake_photo` consent, or when it cannot check it.
      if (res.status === 403) return "refused";
      if (!res.ok) throw new Error(`ai gave no wake challenge: ${res.status}`);
      const { data } = (await res.json()) as {
        data: { method?: unknown; challengeId?: unknown; message?: unknown };
      };
      // Without a vision model ai proposes a button instead of a photo.
      if (data.method !== "photo") return null;
      const { key, params } = MessageRefSchema.parse(data.message);
      if (!key.startsWith(AI_CHALLENGE_PREFIX)) throw new Error("unknown wake challenge");
      return {
        challengeId: IdSchema.parse(data.challengeId),
        key: CHALLENGE_PREFIX + key.slice(AI_CHALLENGE_PREFIX.length),
        params: params as GeneratedChallenge["params"],
      };
    },
    sendPhotoRequest: (userId: string, message: MessageRef, challengeId: string) =>
      tell(userId, "photo-requests", { message, challengeId }),
    sendWakeMessage: (userId: string, message: WakeMessage) => tell(userId, "messages", message),
    sendReply: (userId: string, message: MessageRef) => tell(userId, "replies", { message }),
    sendCheckinReply: async (userId: string, id: string, message: MessageRef): Promise<void> => {
      const url = `${urls.notifyUrl()}/internal/routine/replies`;
      const res = await postAs(userId, url, { id, message });
      if (!res.ok) throw new Error(`notify refused the check-in reply: ${res.status}`);
    },
  };
}

/** Consumes `ai.photo_graded`; same rules as the onboarding consumer. */
export async function runPhotoGradedConsumer(opts: {
  nats: SubscribeLike;
  prefix: string;
  handler: (event: EventEnvelope) => Promise<void>;
  log: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };
}): Promise<void> {
  const sub = opts.nats.subscribe(subject(opts.prefix, PHOTO_GRADED_SUBJECT), {
    queue: SCHEDULE_QUEUE_GROUP,
  });
  for await (const msg of sub) {
    try {
      const parsed = parseEvent(JSON.parse(msg.string()));
      if (!parsed.success || parsed.data.type !== PHOTO_GRADED_SUBJECT) {
        opts.log.warn({ type: PHOTO_GRADED_SUBJECT }, "dropped invalid event");
        continue;
      }
      await opts.handler(parsed.data);
    } catch (err) {
      opts.log.error({ err, type: PHOTO_GRADED_SUBJECT }, "event handler failed");
    }
  }
}
