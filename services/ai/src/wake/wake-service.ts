import { randomInt, randomUUID } from "node:crypto";
import { SETTINGS, type PhotoGrade } from "@my-wife/contracts";
import { encryptBytes, type Keyring } from "../keys/secrets-crypto";
import { DownscaleError } from "./downscale-photo";
import type { ChallengeStore, WakeChallenge } from "./challenge-store";
import type { FailedPhotoStore } from "./failed-photo-store";
import type { VisionModel } from "./vision";

/** Challenge templates (locale keys); `n` is filled for the fingers request. */
const FINGERS_KEY = "ai.wake.challenge.fingers";
const CHALLENGE_KEYS = [FINGERS_KEY, "ai.wake.challenge.sink", "ai.wake.challenge.object"];
/** Fingers to hold up: 1..MAX_FINGERS. */
const MAX_FINGERS = 5;
const WINDOW_KEY = "routine.wake_photo_window_minutes";
const NUDGE_MAX_KEY = "routine.wake_nudge_max";
const RETENTION_KEY = "routine.retention.failed_wake_photo_hours";
const HOUR_MS = 3_600_000;
/** A wake fault is tied to a photo of the same morning: half a day never reaches the next one. */
const SAME_MORNING_MS = 12 * HOUR_MS;
/** A platform delivers a message again for a day at most, so an older send time is not believed. */
const MAX_DELIVERY_DELAY_MS = 24 * HOUR_MS;
/** Platform times are whole seconds from another clock than the one that dated the challenge. */
const PLATFORM_CLOCK_SKEW_MS = 60_000;

/** Whether a photo processed after the window was sent while the challenge was open. */
function sentInWindow(challenge: WakeChallenge, sentAt: Date, now: Date): boolean {
  const sent = sentAt.getTime();
  return (
    sent >= challenge.sentAt.getTime() - PLATFORM_CLOCK_SKEW_MS &&
    sent <= challenge.expiresAt.getTime() &&
    now.getTime() - sent <= MAX_DELIVERY_DELAY_MS
  );
}

/** What the bot does after a grade: `retake` asks for another photo, `button_check_in` falls back. */
export type WakeNext = "done" | "retake" | "button_check_in";
export interface WakePhotoOutcome {
  grade: PhotoGrade;
  next: WakeNext;
}

export class WakeError extends Error {
  constructor(
    readonly code:
      | "consent_required"
      | "consent_unavailable"
      | "not_found"
      | "expired"
      | "already_graded"
      | "empty_image"
      | "key_unusable"
      | "grading_failed"
      | "photo_too_large",
    /** Set with `already_graded`. */
    readonly grade?: PhotoGrade,
  ) {
    super(code);
  }
}

/** A `wake_late` fault that was announced, for a photo graded after the announcement. */
interface WakeFault {
  faultId: string;
  occurredAt: number;
  final: boolean;
}

export interface WakeServiceOptions {
  store: ChallengeStore;
  vision: VisionModel;
  publish: (event: { name: "ai.photo_graded"; userId: string; payload: unknown }) => Promise<void>;
  readSettings: (userId: string) => Promise<Record<string, unknown>>;
  hasConsent: (userId: string) => Promise<boolean>;
  /** Where failing photos wait, encrypted, until the appeal window ends. */
  failedPhotos: FailedPhotoStore;
  /** Secrets keyring; without one a failing photo cannot be kept encrypted, so it is not kept. */
  ring: Keyring | null;
  /** Counts the tokens of a grading towards the user's day. */
  recordUsage?: (userId: string, tokens: number) => Promise<void>;
  /** Whether a vision-capable model is available for the user; without one the flow uses a button. */
  hasVision?: (userId: string) => Promise<boolean>;
  /** Random integer in [0, max); injectable so tests are deterministic. */
  random?: (max: number) => number;
  /** Image-free diagnostics only. */
  warn?: (fields: Record<string, unknown>, message: string) => void;
}

export class WakeService {
  /** By user; in memory like the kept photos themselves. */
  private readonly wakeFaults = new Map<string, WakeFault[]>();

  constructor(private readonly o: WakeServiceOptions) {}

  /** A setting from the registry: the user's value when valid, else the default. */
  private async setting(
    userId: string,
    key: typeof WINDOW_KEY | typeof NUDGE_MAX_KEY | typeof RETENTION_KEY,
  ): Promise<number> {
    const parsed = SETTINGS[key].schema.safeParse((await this.o.readSettings(userId))[key]);
    return parsed.success ? parsed.data : SETTINGS[key].default;
  }

  /** Whether the check-in can use a photo (consent given elsewhere; this is only the model). */
  async visionAvailable(userId: string): Promise<boolean> {
    return this.o.hasVision ? this.o.hasVision(userId) : true;
  }

  /** Links a user's kept failing photo to its fault so the photo goes when the fault is final. */
  linkFault(userId: string, challengeId: string, faultId: string): Promise<number> {
    return this.o.failedPhotos.attachFault(userId, challengeId, faultId);
  }

  /** The fault is final (appeal over): its failing photos are deleted. */
  faultFinal(userId: string, faultId: string): Promise<number> {
    const known = this.wakeFaults.get(userId)?.find((f) => f.faultId === faultId);
    if (known) known.final = true;
    return this.o.failedPhotos.deleteForFault(userId, faultId);
  }

  /** A `wake_late` fault was opened: ties that morning's kept failing photo to it. */
  linkWakeFault(userId: string, faultId: string, occurredAt: Date): Promise<number> {
    const at = occurredAt.getTime();
    // A photo is delivered a day after its morning at most, so older faults can get none.
    const recent = (this.wakeFaults.get(userId) ?? []).filter(
      (f) => f.occurredAt >= at - SAME_MORNING_MS - MAX_DELIVERY_DELAY_MS,
    );
    if (!recent.some((f) => f.faultId === faultId))
      recent.push({ faultId, occurredAt: at, final: false });
    this.wakeFaults.set(userId, recent);
    return this.o.failedPhotos.attachFaultNear(userId, faultId, occurredAt, SAME_MORNING_MS);
  }

  /** Whether any failing photo of the user is kept. */
  async hasPhotos(userId: string): Promise<boolean> {
    return (await this.o.failedPhotos.userIds()).includes(userId);
  }

  /** The consent is given only when the check says so; null when the check itself failed. */
  private async consented(userId: string): Promise<boolean | null> {
    try {
      return await this.o.hasConsent(userId);
    } catch {
      return null;
    }
  }

  /** `acceptUntil` (from schedule, which owns the photo window) keeps the challenge open longer. */
  async createChallenge(userId: string, now: Date, acceptUntil?: Date): Promise<WakeChallenge> {
    if (!(await this.consented(userId))) throw new WakeError("consent_required");
    const windowMinutes = await this.setting(userId, WINDOW_KEY);
    const random = this.o.random ?? randomInt;
    const messageKey = CHALLENGE_KEYS[random(CHALLENGE_KEYS.length)] ?? FINGERS_KEY;
    const challenge: WakeChallenge = {
      id: randomUUID(),
      userId,
      messageKey,
      params: messageKey === FINGERS_KEY ? { n: 1 + random(MAX_FINGERS) } : {},
      sentAt: now,
      expiresAt: new Date(
        Math.max(now.getTime() + windowMinutes * 60_000, acceptUntil?.getTime() ?? 0),
      ),
      status: "open",
      grade: null,
      unclearCount: 0,
    };
    await this.o.store.save(challenge);
    return challenge;
  }

  /**
   * Grades one photo. The image is wiped from memory in every outcome and never logged; only a
   * `fail` photo is kept, encrypted, until the appeal window ends. The grade is informational (a
   * proposal): `unclear` is never a failure, it asks for another photo.
   * `sentAt` is the send time by the chat platform, only ever passed on by our services: a photo
   * sent inside the window is graded even when it is processed after the window closed.
   */
  async submitPhoto(
    userId: string,
    challengeId: string,
    image: Buffer,
    now: Date,
    sentAt?: Date,
  ): Promise<WakePhotoOutcome> {
    try {
      if (image.length === 0) throw new WakeError("empty_image");
      // Checked again here: the consent may be withdrawn after the challenge was sent.
      const consent = await this.consented(userId);
      // A failed check is our failure, not the user's refusal: the caller may try again.
      if (consent === null) throw new WakeError("consent_unavailable");
      if (!consent) throw new WakeError("consent_required");
      const challenge = await this.o.store.get(challengeId);
      if (!challenge || challenge.userId !== userId) throw new WakeError("not_found");
      if (challenge.status === "graded") {
        // The caller must not take a closed pass or fail for the retry limit (`unclear`).
        throw new WakeError("already_graded", challenge.grade ?? undefined);
      }
      const late = now.getTime() > challenge.expiresAt.getTime();
      if (late && !(sentAt && sentInWindow(challenge, sentAt, now))) throw new WakeError("expired");
      let grade: PhotoGrade;
      let tokens = 0;
      try {
        grade = await this.o.vision.grade({
          userId,
          image,
          challengeKey: challenge.messageKey,
          params: challenge.params,
          onUsage: (used) => (tokens += used),
        });
      } catch (error) {
        // The error text could carry request data; log only the fact.
        const code = error instanceof DownscaleError ? { code: error.code } : {};
        this.o.warn?.({ challengeId, ...code }, "wake photo grading failed");
        const reason = (error as { reason?: unknown } | null)?.reason;
        if (reason === "photo_too_large") throw new WakeError(reason);
        // The user's key being refused is theirs to fix, not a failure of the provider.
        throw new WakeError(reason === "key_invalid" ? "key_unusable" : "grading_failed");
      }
      await this.o.recordUsage?.(userId, tokens);
      await this.o.publish({
        name: "ai.photo_graded",
        userId,
        payload: { challengeId, grade, gradedAt: now.toISOString() },
      });
      let next: WakeNext = "done";
      let unclearCount = challenge.unclearCount;
      if (grade === "unclear") {
        unclearCount += 1;
        const max = await this.setting(userId, NUDGE_MAX_KEY);
        next = unclearCount >= max ? "button_check_in" : "retake";
      }
      if (grade === "fail") await this.keepFailed(userId, challenge, image, now);
      await this.o.store.save({
        ...challenge,
        grade,
        unclearCount,
        status: next === "retake" ? "open" : "graded",
      });
      return { grade, next };
    } finally {
      image.fill(0);
    }
  }

  /** Deletes failing photos whose appeal window has ended; run by a periodic job. */
  purgeExpired(now: Date): Promise<number> {
    return this.o.failedPhotos.deleteExpired(now);
  }

  /**
   * Deletes the photos of users whose consent is gone, for a revocation whose event never arrived.
   * A check that fails deletes nothing: the retention time still ends those photos.
   */
  async purgeRevoked(): Promise<number> {
    let deleted = 0;
    for (const userId of await this.o.failedPhotos.userIds()) {
      const granted = await this.o.hasConsent(userId).catch(() => null);
      if (granted === false) deleted += await this.deleteAllFor(userId);
    }
    return deleted;
  }

  /** Deletes every kept photo of the user at once (the `wake_photo` consent was revoked). */
  deleteAllFor(userId: string): Promise<number> {
    return this.o.failedPhotos.deleteForUser(userId);
  }

  private async keepFailed(
    userId: string,
    challenge: WakeChallenge,
    image: Buffer,
    now: Date,
  ): Promise<void> {
    const challengeId = challenge.id;
    if (!this.o.ring) {
      this.o.warn?.({ challengeId }, "failing wake photo not kept: no encryption key");
      return;
    }
    const hours = await this.setting(userId, RETENTION_KEY);
    // The fault of this morning may have been announced before the photo was graded.
    const fault = this.wakeFaults
      .get(userId)
      ?.find((f) => Math.abs(f.occurredAt - challenge.sentAt.getTime()) <= SAME_MORNING_MS);
    // A photo goes when its fault is final, so one that is already final keeps none.
    if (fault?.final) return;
    const id = randomUUID();
    const dropped = await this.o.failedPhotos.save({
      id,
      userId,
      challengeId,
      sealed: encryptBytes(image, this.o.ring, `${userId}:wake_photo:${id}`),
      ...(fault ? { faultId: fault.faultId } : {}),
      keptAt: now,
      deleteAfter: new Date(now.getTime() + hours * HOUR_MS),
    });
    if (dropped > 0) this.o.warn?.({ dropped }, "kept wake photos dropped: memory limit");
    // A revocation that arrived while the photo was graded must not leave it behind. A check that
    // fails deletes nothing: earlier photos may be evidence of open faults.
    if ((await this.o.hasConsent(userId).catch(() => null)) === false)
      await this.deleteAllFor(userId);
  }
}
