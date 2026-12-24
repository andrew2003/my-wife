/**
 * Bounds on the memory that uploaded files (wake photos and evidence) may take in the ai container
 * (256 MB). These are transport limits, not settings.
 */
import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * The largest file taken: the most a Discord user without a paid plan can upload, far above a
 * Telegram photo, and the default of `evidence.max_file_mb`. One costs about 100 MB while the model
 * call runs; twice the size does not fit the container.
 */
const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** That file as base64, plus the JSON around it. It is also all that may be held at one time. */
export const UPLOAD_BODY_LIMIT = Math.ceil(UPLOAD_MAX_BYTES / 3) * 4 + 1024;

/**
 * How long a wake photo waits for room before it is refused. notify waits 30 seconds for the grade,
 * and grading takes up to 18 (two consent checks of 5 and the model call of 8).
 */
export const WAKE_PHOTO_WAIT_MS = 8_000;
/**
 * The same for an evidence file. rules reads the files of one answer side by side and gives all of
 * them 26 seconds, so large ones have to take their turn.
 */
export const EVIDENCE_WAIT_MS = 15_000;
/** A body from this size on has the memory of earlier uploads collected before it is read. */
const COLLECT_FROM_BYTES = 1024 * 1024;
/** Told to a refused caller, in seconds. */
const RETRY_AFTER_SECONDS = 5;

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
 * One memory budget for every route that takes a file. The bodies held at one time, over all users
 * and routes, are one of the largest or several smaller ones; a request that does not fit waits
 * before it is read, and is answered 503 `busy` when no room comes in time.
 *
 * The budget alone does not bound the container: the runtime frees the large buffers and strings of
 * a finished upload late, so back-to-back uploads pile up past 256 MB. `collect` frees them first;
 * it exists only under `--expose-gc` (the Dockerfile).
 */
export function createUploadBudget(collect: (() => void) | undefined = globalThis.gc) {
  let inFlightBytes = 0;
  const waiting = new Set<Waiter>();
  const reservations = new WeakMap<FastifyRequest, Reservation>();

  const fits = (r: Reservation) => inFlightBytes + r.bytes <= UPLOAD_BODY_LIMIT;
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
  const room = (r: Reservation, reply: FastifyReply, maxWaitMs: number): Promise<boolean> => {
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
    /** The options of one upload route; `tooLarge` is its error code for a body over the limit. */
    route({ maxWaitMs, tooLarge }: { maxWaitMs: number; tooLarge: string }) {
      return {
        bodyLimit: UPLOAD_BODY_LIMIT,
        onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
          // Without a declared size the body may be as large as the route allows.
          const bytes = Number(req.headers["content-length"] ?? UPLOAD_BODY_LIMIT);
          // Over the route limit nothing is kept: the body is refused with 413.
          if (bytes > UPLOAD_BODY_LIMIT || reply.raw.destroyed) return;
          const reservation = { bytes, held: false, started: false };
          if (!(await room(reservation, reply, maxWaitMs)))
            return reply
              .code(503)
              .header("retry-after", String(RETRY_AFTER_SECONDS))
              .send({ ok: false, error: "busy" });
          reservations.set(req, reservation);
          if (collect && bytes >= COLLECT_FROM_BYTES) {
            // One turn later the finished request before this one is no longer referenced.
            await new Promise((resolve) => setImmediate(resolve));
            collect();
          }
          // A request that never reaches its handler gives the room back here.
          const unused = () => {
            if (!reservation.started) release(reservation);
          };
          if (reply.raw.destroyed) unused();
          else reply.raw.once("close", unused);
        },
        errorHandler: (error: { code?: string }, _req: FastifyRequest, reply: FastifyReply) => {
          if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE")
            return reply.code(413).send({ ok: false, error: tooLarge });
          // Anything else goes to the app's handler.
          throw error;
        },
      };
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
