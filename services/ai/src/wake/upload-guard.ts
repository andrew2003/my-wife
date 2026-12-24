/**
 * Bounds on the memory wake photo uploads may take in the ai container (256 MB). These are
 * transport limits, not settings.
 */
import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * The largest photo graded: the most a Discord user without a paid plan can upload, and far above a
 * Telegram photo. One costs about 100 MB while graded; twice the size does not fit the container.
 */
const WAKE_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
/** That photo as base64, plus the JSON around it. */
export const WAKE_PHOTO_BODY_LIMIT = Math.ceil(WAKE_PHOTO_MAX_BYTES / 3) * 4 + 1024;

/**
 * How long an upload waits for room before it is refused. notify waits 30 seconds for the grade,
 * and grading takes up to 18 (two consent checks of 5 and the model call of 8).
 */
const WAKE_PHOTO_WAIT_MS = 8_000;

interface Reservation {
  bytes: number;
  held: boolean;
  /** Set once the handler runs: from then on only the handler gives the room back. */
  started: boolean;
}

interface Waiter {
  reservation: Reservation;
  admit: () => void;
}

/**
 * The memory budget of the photo upload route. The bodies held at one time, over all users, are one
 * of the largest or several of the usual size; a request that does not fit waits before it is read.
 */
export function createWakePhotoUploads(maxWaitMs = WAKE_PHOTO_WAIT_MS) {
  let inFlightBytes = 0;
  const waiting = new Set<Waiter>();
  const reservations = new WeakMap<FastifyRequest, Reservation>();

  const fits = (r: Reservation) => inFlightBytes + r.bytes <= WAKE_PHOTO_BODY_LIMIT;
  const hold = (r: Reservation) => {
    r.held = true;
    inFlightBytes += r.bytes;
  };
  const release = (r: Reservation) => {
    if (!r.held) return;
    r.held = false;
    inFlightBytes -= r.bytes;
    for (const waiter of waiting) {
      if (!fits(waiter.reservation)) continue;
      waiting.delete(waiter);
      waiter.admit();
    }
  };
  /** True once the room is held; false when none came in time or the caller went away. */
  const room = (r: Reservation, reply: FastifyReply): Promise<boolean> => {
    if (fits(r)) {
      hold(r);
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const settle = (admitted: boolean) => {
        clearTimeout(timer);
        reply.raw.off("close", giveUp);
        waiting.delete(waiter);
        resolve(admitted);
      };
      const giveUp = () => settle(false);
      const waiter: Waiter = {
        reservation: r,
        admit: () => {
          hold(r);
          settle(true);
        },
      };
      const timer = setTimeout(giveUp, maxWaitMs);
      reply.raw.once("close", giveUp);
      waiting.add(waiter);
    });
  };

  return {
    routeOptions: {
      bodyLimit: WAKE_PHOTO_BODY_LIMIT,
      onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
        // Without a declared size the body may be as large as the route allows.
        const bytes = Number(req.headers["content-length"] ?? WAKE_PHOTO_BODY_LIMIT);
        // Over the route limit nothing is kept: the body is refused with 413.
        if (bytes > WAKE_PHOTO_BODY_LIMIT || reply.raw.destroyed) return;
        const reservation = { bytes, held: false, started: false };
        if (!(await room(reservation, reply)))
          return reply.code(503).send({ ok: false, error: "busy" });
        reservations.set(req, reservation);
        // A request that never reaches its handler gives the room back here.
        const unused = () => {
          if (!reservation.started) release(reservation);
        };
        if (reply.raw.destroyed) unused();
        else reply.raw.once("close", unused);
      },
      errorHandler: (error: { code?: string }, _req: FastifyRequest, reply: FastifyReply) => {
        if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE")
          return reply.code(413).send({ ok: false, error: "photo_too_large" });
        // Anything else goes to the app's handler.
        throw error;
      },
    },
    /**
     * Called by the handler before its first await. The room stays held until the returned
     * function is called, also when the caller has gone: the buffers live as long as the handler.
     */
    start(req: FastifyRequest): () => void {
      const reservation = reservations.get(req);
      if (!reservation) return () => {};
      reservation.started = true;
      // Given back by a close just before the handler ran: the body is in memory all the same.
      if (!reservation.held) hold(reservation);
      return () => release(reservation);
    },
  };
}
