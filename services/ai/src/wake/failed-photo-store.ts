import type { SealedBytes } from "../keys/secrets-crypto";

/** A failing wake photo kept (encrypted) as evidence until the appeal window ends. */
export interface FailedPhoto {
  id: string;
  userId: string;
  challengeId: string;
  /** The image, sealed with the secrets keyring and bound to the user; never plain. */
  sealed: SealedBytes;
  /** The fault this photo belongs to, once one is linked; the photo goes when it is final. */
  faultId?: string;
  keptAt: Date;
  /** The appeal window end: `keptAt` plus `routine.retention.failed_wake_photo_hours`. */
  deleteAfter: Date;
}

/**
 * What the in-memory store may hold over all users: two of the largest photos, or many of the usual
 * size. A memory limit of the container, not a setting.
 */
const MAX_KEPT_BYTES = 20 * 1024 * 1024 + 1024;

/** Port for failing-photo storage; the Drizzle table comes with the persistence issue. */
export interface FailedPhotoStore {
  /** Keeps the photo; returns how many were dropped to stay within the memory limit. */
  save(photo: FailedPhoto): Promise<number>;
  /** Removes every photo whose `deleteAfter` is at or before `now`; returns how many. */
  deleteExpired(now: Date): Promise<number>;
  /** Links the kept photos of a challenge to the fault they belong to; returns how many. */
  attachFault(userId: string, challengeId: string, faultId: string): Promise<number>;
  /**
   * Links the user's photos that have no fault yet and were kept within `withinMs` of `at` to the
   * fault; returns how many.
   */
  attachFaultNear(userId: string, faultId: string, at: Date, withinMs: number): Promise<number>;
  /** Every user with a kept photo, for the consent sweep. */
  userIds(): Promise<string[]>;
  /** Removes the photos of a fault that is final; returns how many. */
  deleteForFault(userId: string, faultId: string): Promise<number>;
  /** Removes every photo of one user (consent revoked); returns how many. */
  deleteForUser(userId: string): Promise<number>;
}

export class InMemoryFailedPhotoStore implements FailedPhotoStore {
  private readonly rows = new Map<string, FailedPhoto>();

  constructor(private readonly maxBytes = MAX_KEPT_BYTES) {}

  async save(photo: FailedPhoto): Promise<number> {
    this.rows.set(photo.id, { ...photo });
    return this.dropOverLimit(photo.id);
  }

  async deleteExpired(now: Date): Promise<number> {
    return this.removeWhere((p) => p.deleteAfter.getTime() <= now.getTime());
  }

  async attachFault(userId: string, challengeId: string, faultId: string): Promise<number> {
    let n = 0;
    for (const p of this.rows.values()) {
      if (p.userId === userId && p.challengeId === challengeId) {
        p.faultId = faultId;
        n += 1;
      }
    }
    return n;
  }

  async attachFaultNear(
    userId: string,
    faultId: string,
    at: Date,
    withinMs: number,
  ): Promise<number> {
    let n = 0;
    for (const p of this.rows.values()) {
      const near = Math.abs(p.keptAt.getTime() - at.getTime()) <= withinMs;
      if (p.userId === userId && p.faultId === undefined && near) {
        p.faultId = faultId;
        n += 1;
      }
    }
    return n;
  }

  async userIds(): Promise<string[]> {
    return [...new Set([...this.rows.values()].map((p) => p.userId))];
  }

  async deleteForFault(userId: string, faultId: string): Promise<number> {
    return this.removeWhere((p) => p.userId === userId && p.faultId === faultId);
  }

  async deleteForUser(userId: string): Promise<number> {
    return this.removeWhere((p) => p.userId === userId);
  }

  size(): number {
    return this.rows.size;
  }

  /** Raw rows, for tests that check nothing is stored in the clear. */
  dump(): FailedPhoto[] {
    return [...this.rows.values()];
  }

  /**
   * Photos are only kept evidence: no fault, point or penalty reads them, so dropping one never
   * counts against the user. Those without a fault go first, then the oldest; the newest one only
   * when it alone is over the limit.
   */
  private dropOverLimit(newest: string): number {
    let bytes = 0;
    for (const p of this.rows.values()) bytes += p.sealed.payload.length;
    const rank = (p: FailedPhoto) => (p.id === newest ? 2 : p.faultId === undefined ? 0 : 1);
    const order = [...this.rows.values()].sort(
      (a, b) => rank(a) - rank(b) || a.keptAt.getTime() - b.keptAt.getTime(),
    );
    let dropped = 0;
    for (const p of order) {
      if (bytes <= this.maxBytes) break;
      this.rows.delete(p.id);
      bytes -= p.sealed.payload.length;
      dropped += 1;
    }
    return dropped;
  }

  private removeWhere(test: (p: FailedPhoto) => boolean): number {
    let n = 0;
    for (const [id, p] of this.rows) {
      if (test(p)) {
        this.rows.delete(id);
        n += 1;
      }
    }
    return n;
  }
}
