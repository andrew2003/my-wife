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
  /**
   * ai will not check the photo, and not by a failure of ours: it is not an accepted check-in.
   * `sentAt` names the photo for `photo_too_large`.
   */
  reportRefusal(
    userId: string,
    challengeId: string,
    reason: ReportedRefusal,
    sentAt?: string,
  ): Promise<void>;
  /** True while schedule holds a photo of this challenge that has no grade yet. */
  holdsPhoto?(userId: string, challengeId: string): Promise<boolean>;
}

/** What ai does next; `button_check_in` means it takes no further photo of this challenge. */
export type GradeNext = "done" | "retake" | "button_check_in";

/** ai grades the photo (`GradePhotoRequest`); the result comes back as `ai.photo_graded`. */
export interface AiWakePort {
  gradePhoto(
    userId: string,
    request: { challengeId: string; challengeKey: string; imageBase64: string; sentAt?: string },
  ): Promise<void | GradeNext>;
}

/** The refusals schedule acts on; `limit_reached` is the unclear limit of ai. */
export type ScheduleRefusal = "consent_required" | "key_unusable" | "limit_reached";

/** `photo_too_large` takes that one photo back: the morning is judged as if it never came. */
export type ReportedRefusal = ScheduleRefusal | "photo_too_large";

/** `already_graded`: a photo of this challenge passed or failed, and that grade settles it. */
export type AiRefusal = ScheduleRefusal | "already_graded";

/** ai is up and will not grade this photo, for a reason on the user's side. */
export class AiRefusedError extends Error {
  constructor(readonly reason: AiRefusal) {
    super(`ai refused the photo: ${reason}`);
  }
}

/**
 * The photo reached ai after it closed the challenge. Not the user's refusal, but unlike other
 * failures of ours a resend cannot be checked either.
 */
export class AiExpiredError extends Error {
  constructor() {
    super("ai no longer takes a photo of this challenge");
  }
}

/** The photo file is larger than ai, or the user's model, takes: the same file fails again. */
export class AiPhotoTooLargeError extends Error {
  /** `busy`: ai had no room for a file of this size; it was not judged. */
  constructor(readonly busy = false) {
    super("the photo is too large to grade");
  }
}

/** ai stayed busy because of the user's own uploads: it was not judged, and we lost nothing. */
class AiBusyOwnError extends Error {
  constructor() {
    super("ai is busy with the user's own uploads");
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
    readonly grade?: unknown,
    /** ai blames its `busy` on the user's own uploads. */
    readonly own = false,
  ) {
    super(`request failed with status ${status}`);
  }
}

const REFUSAL_MESSAGES: Record<AiRefusal, MessageRef> = {
  consent_required: { key: "routine.wake_photo_consent_off", params: {} },
  key_unusable: { key: "routine.wake_photo_key_unusable", params: {} },
  limit_reached: { key: "routine.wake_photo_limit", params: {} },
  already_graded: { key: "routine.wake_photo_already_checked", params: {} },
};

const TOO_LARGE_MESSAGE: MessageRef = { key: "routine.wake_photo_too_large", params: {} };

const BUSY_OWN_MESSAGE: MessageRef = { key: "routine.wake_photo_busy_own", params: {} };

const TOO_LARGE_BUSY_MESSAGE: MessageRef = {
  key: "routine.wake_photo_too_large_busy",
  params: {},
};

/**
 * A photo longer than this as base64 is one ai may have to downscale, and holds with no other
 * upload: over 10 MiB of request body, less the JSON around the photo. Transport, not a setting.
 */
const AI_HELD_ALONE_FROM_BASE64 = 10 * 1024 * 1024 - 1024;

/**
 * Waits before asking a busy ai again (transport, not a setting). Short, because the user waits for
 * the answer, and a next photo of the same challenge waits behind this one.
 */
const BUSY_RETRY_MS = [2_000, 5_000];

/** Waits between the attempts to tell schedule about a photo (transport, not a setting). */
const REPORT_RETRY_MS = [5_000, 30_000, 120_000, 600_000];

/**
 * Waits between the looks at schedule for a grade ai gave and schedule has not applied yet
 * (transport, not a setting). The grade comes over the bus, normally within the first wait.
 */
const GRADE_APPLY_WAITS_MS = [100, 250, 500, 1_000, 2_000, 4_000];

/** How long a grade is remembered for a next photo of its challenge (a memory bound). */
const GRADE_MEMORY_MS = 600_000;

/** How long one look at schedule may take. */
const LOOK_WAIT_MS = 2_000;

/** A photo schedule has to hear of: one we lost, or with `refusal` one that will not be checked. */
interface PendingReport {
  userId: string;
  sentAt: string;
  refusal?: ReportedRefusal;
  attempt: number;
  timer?: NodeJS.Timeout;
}

/**
 * Takes over what is left of a hand-off, the grading, so that the chat's webhook does not wait for
 * it. False: not taken, and the caller of the handler gets the outcome itself.
 */
export type DetachGrading = (grading: Promise<MessageRef | undefined>) => boolean;

/**
 * `onPhoto` for the channel service. A photo goes to ai only when schedule accepts it (inside the
 * window); otherwise schedule has already answered in plain words. The bytes are wiped in every
 * outcome and are never stored or logged.
 *
 * Photos and retries of one challenge take turns, and no newer photo is handed over while schedule
 * does not know of a lost or refused one: a late report would act on whatever photo schedule holds
 * by then.
 *
 * With `detach`, the handler returns once schedule holds the accepted photo and leaves the grading
 * to the caller (#1687). Schedule blames nothing on a photo it holds without a grade, so stopping
 * the process before the grade cannot make a fault. The turn lasts until the grade is in, so the
 * next photo of the challenge is handed over only after it, in the order the two were sent.
 *
 * ai answers before schedule has the grade from the bus, and schedule refuses a photo while it
 * holds one without a grade. So a next photo first waits, for a bounded time, until schedule has
 * applied it (#1689); after that schedule answers for itself. A grade that did not arrive in that
 * time is not waited for again, so queued photos do not each repeat the wait (#1695).
 *
 * An oversize photo is not lost by us: schedule takes it back without excusing anything, and the
 * returned message asks for a smaller one (#1697). The same goes for a photo large enough to be
 * held alone by ai that stays busy: anyone can make ai busy, so that must excuse nothing (#1708).
 * So must a photo of any size when ai says the user's own uploads keep it busy (#1737); schedule
 * takes it back the same way, on the one route that drops a photo and excuses nothing.
 *
 * Otherwise the photo is released only when our side lost it. When ai refuses it for a reason of the user,
 * schedule is told it was refused and the returned message says why. An error means the photo did not get through; unless it is a
 * `UserToldError`, the caller asks the user to send it again.
 */
export function createWakePhotoHandler(deps: { schedule: ScheduleWakePort; ai: AiWakePort }) {
  /** Lost or refused photos schedule has not heard of yet, by challenge. In memory only. */
  const unreported = new Map<string, PendingReport>();

  /** The last task of each busy challenge. */
  const turns = new Map<string, Promise<unknown>>();
  const inTurn = <T>(challengeId: string, task: () => Promise<T>): Promise<T> => {
    const result = (turns.get(challengeId) ?? Promise.resolve()).then(task);
    const done: Promise<void> = result
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        if (turns.get(challengeId) === done) turns.delete(challengeId);
      });
    turns.set(challengeId, done);
    return result;
  };

  /** Challenges ai graded and schedule was not yet seen to apply. In memory only. */
  const graded = new Map<string, NodeJS.Timeout>();
  const gradeSeen = (challengeId: string): void => {
    clearTimeout(graded.get(challengeId));
    graded.delete(challengeId);
  };
  const gradeGiven = (challengeId: string): void => {
    gradeSeen(challengeId);
    const timer = setTimeout(() => graded.delete(challengeId), GRADE_MEMORY_MS);
    timer.unref();
    graded.set(challengeId, timer);
  };

  const gradeApplied = async (userId: string, challengeId: string): Promise<void> => {
    if (!graded.has(challengeId)) return;
    for (let attempt = 0; ; attempt++) {
      // A failed look tells nothing, so it counts as not applied yet.
      const held = await deps.schedule.holdsPhoto?.(userId, challengeId).catch(() => true);
      if (!held) return gradeSeen(challengeId);
      const wait = GRADE_APPLY_WAITS_MS[attempt];
      // Waited out: the photos queued behind this one go straight to schedule.
      if (wait === undefined) return gradeSeen(challengeId);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  };

  const forget = (challengeId: string): PendingReport | undefined => {
    const lost = unreported.get(challengeId);
    clearTimeout(lost?.timer);
    unreported.delete(challengeId);
    return lost;
  };

  const remember = (challengeId: string, lost: PendingReport): void => {
    const known = forget(challengeId);
    // The earliest send time is the one that can still excuse the morning.
    const sentAt =
      known && Date.parse(known.sentAt) < Date.parse(lost.sentAt) ? known.sentAt : lost.sentAt;
    const entry: PendingReport = { ...lost, sentAt };
    const delay = REPORT_RETRY_MS[entry.attempt];
    if (delay !== undefined) {
      const timer = setTimeout(() => {
        void inTurn(challengeId, async () => {
          // A photo that came first has reported it, or started a new wait.
          if (unreported.get(challengeId)?.timer !== timer) return;
          forget(challengeId);
          await report(challengeId, { ...entry, attempt: entry.attempt + 1 }, sentAt);
        });
      }, delay);
      timer.unref();
      entry.timer = timer;
    }
    unreported.set(challengeId, entry);
  };

  /**
   * `told`: schedule took the report (for a lost photo: it asked for another one). `refused`: it
   * will never take the report. `unreachable`: it does not know yet, and the report is kept.
   */
  async function report(
    challengeId: string,
    lost: PendingReport,
    sentAt?: string,
  ): Promise<"told" | "unchanged" | "refused" | "unreachable"> {
    try {
      if (lost.refusal) {
        const named = lost.refusal === "photo_too_large" ? ([lost.sentAt] as const) : ([] as const);
        await deps.schedule.reportRefusal(lost.userId, challengeId, lost.refusal, ...named);
        return "told";
      }
      const res = await deps.schedule.reportFailure(lost.userId, challengeId, sentAt);
      return res && !res.released ? "unchanged" : "told";
    } catch (error) {
      // A 4xx is schedule's final answer; anything else is worth another try.
      if (error instanceof RequestError && error.status < 500) return "refused";
      remember(challengeId, lost);
      return "unreachable";
    }
  }

  const handOver = async (
    photo: PhotoHandoff,
    challengeId: string,
    grading: () => void,
  ): Promise<MessageRef | undefined> => {
    const { userId, sentAt } = photo;
    const lost = { userId, sentAt, attempt: 0 };
    // The send time of an earlier lost photo must reach schedule before this photo does.
    const earlier = forget(challengeId);
    if (earlier && (await report(challengeId, earlier, earlier.sentAt)) === "unreachable") {
      throw new Error("schedule does not know of an earlier photo yet");
    }
    await gradeApplied(userId, challengeId);
    // `photo_too_large` is how schedule drops a photo without excusing anything. Reporting it as
    // lost would excuse the morning.
    const takeBack = async (message: MessageRef) => {
      await report(challengeId, { ...lost, refusal: "photo_too_large" });
      return message;
    };
    // The same file fails again.
    const tooLarge = () => takeBack(TOO_LARGE_MESSAGE);
    let verdict: { accepted: boolean; challengeKey: string } | null;
    try {
      verdict = await deps.schedule.reportPhoto(userId, challengeId, sentAt);
    } catch (error) {
      // schedule may hold the photo although its answer did not reach us.
      if (photo.tooLarge) return tooLarge();
      const outcome = await report(challengeId, lost, sentAt);
      throw outcome === "told" ? new UserToldError(error) : error;
    }
    if (!verdict?.accepted) return;
    if (photo.tooLarge) return tooLarge();
    // The download failed: our side lost the proof, so the user is asked to send it again.
    if (photo.bytes.length === 0) {
      const outcome = await report(challengeId, lost);
      if (outcome === "refused" || outcome === "unreachable") {
        throw new Error("could not download the photo or tell schedule");
      }
      return;
    }
    try {
      const request = {
        challengeId,
        challengeKey: verdict.challengeKey,
        imageBase64: Buffer.from(photo.bytes).toString("base64"),
        // A photo processed after the window is still graded when it was sent inside it.
        sentAt,
      };
      grading();
      // The answer to a graded photo, the unclear limit included, is schedule's to give.
      await deps.ai.gradePhoto(userId, request);
      gradeGiven(challengeId);
    } catch (error) {
      // Not a failure of ours: releasing it would excuse the morning.
      if (error instanceof AiRefusedError) {
        const { reason } = error;
        if (reason !== "already_graded") await report(challengeId, { ...lost, refusal: reason });
        return REFUSAL_MESSAGES[reason];
      }
      // To schedule this is like the retry limit: no other photo is taken, and one sent in time
      // is excused. Releasing it would ask the user for a resend.
      if (error instanceof AiExpiredError) {
        await report(challengeId, { ...lost, refusal: "limit_reached" });
        return { key: "routine.wake_photo_expired", params: {} };
      }
      if (error instanceof AiBusyOwnError) return takeBack(BUSY_OWN_MESSAGE);
      if (error instanceof AiPhotoTooLargeError)
        return takeBack(error.busy ? TOO_LARGE_BUSY_MESSAGE : TOO_LARGE_MESSAGE);
      const outcome = await report(challengeId, lost);
      throw outcome === "told" || outcome === "unchanged" ? new UserToldError(error) : error;
    }
  };

  return async (photo: PhotoHandoff, detach?: DetachGrading): Promise<MessageRef | undefined> => {
    try {
      const { challengeId } = photo;
      if (!challengeId) return;
      let grading = () => {};
      const reachedAi = new Promise<boolean>((resolve) => (grading = () => resolve(true)));
      const outcome = inTurn(challengeId, () => handOver(photo, challengeId, grading));
      const settled = () => false;
      const pending = await Promise.race([reachedAi, outcome.then(settled, settled)]);
      if (pending && detach?.(outcome)) return;
      return await outcome;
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
    const failure = (await res.json().catch(() => null)) as {
      error?: unknown;
      grade?: unknown;
    } | null;
    const own = res.headers.get("x-busy-cause") === "own";
    throw new RequestError(res.status, failure?.error, failure?.grade, own);
  }
  return res.json();
}

/** Today's wake challenge of the user, as schedule holds it. */
async function readWake(
  scheduleUrl: string,
  userId: string,
  policy: FetchPolicy,
): Promise<{ challengeId: string; state: string } | null> {
  const res = await fetchWithPolicy(
    `${scheduleUrl}/wake/today`,
    { headers: { "x-user-id": userId } },
    policy,
  );
  if (!res.ok) throw new Error(`schedule gave no wake challenge: ${res.status}`);
  const { data } = (await res.json()) as {
    data: { wake: { challengeId: string; state: string } | null };
  };
  return data.wake;
}

/**
 * Longer than ai may take (its consent check and the model call), so a photo is never released
 * while its grade is still on the way.
 */
const AI_GRADE_WAIT_MS = 30_000;

/** ai's answers that are about the user, not about ai being unavailable. */
const AI_REFUSALS: Record<string, AiRefusal> = {
  "403:consent_required": "consent_required",
  "409:key_unusable": "key_unusable",
  "409:already_graded": "already_graded",
};

function refusalOf({ status, code, grade }: RequestError): AiRefusal | undefined {
  const reason = AI_REFUSALS[`${status}:${String(code)}`];
  // Only an `unclear` close is the retry limit. Reporting a pass or a fail as the limit would
  // excuse a failed photo whose grade schedule has not applied yet.
  return reason === "already_graded" && grade === "unclear" ? "limit_reached" : reason;
}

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
      reportRefusal: async (userId, challengeId, reason, sentAt) => {
        const url = `${urls.schedule}/wake/photos/refused`;
        const body = { challengeId, reason, ...(sentAt ? { sentAt } : {}) };
        await postJson(url, userId, body, { idempotent: true });
      },
      holdsPhoto: async (userId, challengeId) => {
        const wake = await readWake(urls.schedule, userId, { timeoutMs: LOOK_WAIT_MS });
        return wake?.challengeId === challengeId && wake.state === "received";
      },
    },
    ai: {
      gradePhoto: async (userId, request) => {
        const url = `${urls.ai}/wake/challenges/${request.challengeId}/photo`;
        const body = { imageBase64: request.imageBase64, sentAt: request.sentAt };
        // One busy answer blamed on the user's uploads is enough, however the retries end.
        let busyOwn = false;
        for (let attempt = 0; ; attempt++) {
          try {
            const json = (await postJson(url, userId, body, { timeoutMs: AI_GRADE_WAIT_MS })) as {
              data?: { next?: GradeNext };
            };
            return json.data?.next;
          } catch (error) {
            if (!(error instanceof RequestError)) throw error;
            const { status, code } = error;
            busyOwn ||= error.own;
            // ai refused the upload before reading it, so asking again cannot grade it twice.
            const wait = BUSY_RETRY_MS[attempt];
            if (status === 503 && code === "busy" && wait !== undefined) {
              await new Promise((resolve) => setTimeout(resolve, wait));
              continue;
            }
            if (status === 503 && code === "busy" && busyOwn) throw new AiBusyOwnError();
            const heldAlone = request.imageBase64.length > AI_HELD_ALONE_FROM_BASE64;
            if (status === 503 && code === "busy" && heldAlone)
              throw new AiPhotoTooLargeError(true);
            if (status === 410 && code === "expired") throw new AiExpiredError();
            if (status === 413 && code === "photo_too_large") throw new AiPhotoTooLargeError();
            const reason = refusalOf(error);
            throw reason ? new AiRefusedError(reason) : error;
          }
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
}): ReturnType<typeof createWakePhotoHandler> {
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
    const wake = await readWake(urls.scheduleUrl(), userId, { idempotent: true });
    return wake && wake.state !== "graded" ? wake.challengeId : null;
  };
}
