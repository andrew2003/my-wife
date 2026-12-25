/**
 * Bounds on the memory that uploaded files (wake photos and evidence) may take in the ai container
 * (256 MB). These are transport limits, not settings.
 */
import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * The largest file taken: the most a Discord user without a paid plan can upload, far above a
 * Telegram photo, and the default of `evidence.max_file_mb`.
 */
const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** That file as base64, plus the JSON around it. */
export const UPLOAD_BODY_LIMIT = Math.ceil(UPLOAD_MAX_BYTES / 3) * 4 + 1024;
/**
 * The bodies held at one time: the files of one answer (`rules` takes 4 and reads them side by
 * side). Once read, a file is held only as its bytes and streamed to the model.
 */
const HELD_LIMIT = 4 * UPLOAD_BODY_LIMIT;
/**
 * The uploads held at one time, whatever their size: each costs memory beyond its bytes (request,
 * connection to the provider, copies of a small file), so bytes alone would let hundreds of small
 * ones in. 8 answers of 4 files.
 */
export const HELD_COUNT_LIMIT = 32;
/** Wake photos keep a smaller share of it: one of the largest, or several of the usual size. */
const WAKE_PHOTO_HELD_LIMIT = UPLOAD_BODY_LIMIT;

/**
 * How long a wake photo waits for room before it is refused. notify waits 30 seconds for the grade,
 * and grading takes up to 18 (two consent checks of 5 and the model call of 8), plus 3 for a photo
 * that has to be downscaled first.
 */
export const WAKE_PHOTO_WAIT_MS = 8_000;
/**
 * The same for an evidence file. rules gives the reading of one answer 26 seconds; this is what a
 * second large answer waits for the first.
 */
export const EVIDENCE_WAIT_MS = 15_000;
/**
 * A body from this size on is large: receiving and decoding one costs several times its size, so
 * only one is at that stage at a time, and the memory of earlier uploads is collected first.
 */
const LARGE_FROM_BYTES = 1024 * 1024;
/** Set to `own` on a `busy` answer when the caller's other uploads were in the way. */
export const BUSY_CAUSE_HEADER = "x-busy-cause";
/** Told to a refused caller, in seconds. */
const RETRY_AFTER_SECONDS = 5;

interface Reservation {
  bytes: number;
  wake: boolean;
  /** Whose upload it is, by the header the calling service sets. */
  user: string | undefined;
  /** Set when this user's other uploads were what kept it from its room, at any time (#1737). */
  blockedByOwn: boolean;
  /** A large body that is not decoded yet. */
  reading: boolean;
  held: boolean;
  /** Held only while nothing else is, and keeps everything else out. */
  alone: boolean;
  /** Set once the handler runs: from then on only the handler gives the room back. */
  started: boolean;
}

interface Waiter {
  reservation: Reservation;
  admit: () => void;
}

/** What a handler does with its room. */
export interface UploadRoom {
  /** The body is decoded and no longer referenced: the next large one may be read. */
  decoded(): void;
  release(): void;
}

/**
 * One memory budget for every route that takes a file, over all users. A request that does not fit
 * waits before it is read, and is answered 503 `busy` when no room comes in time. The answer carries
 * `BUSY_CAUSE_HEADER` when the caller's other uploads were in the way, which a platform load is not
 * (#1737).
 *
 * The budget alone does not bound the container: the runtime frees the large buffers and strings of
 * a finished upload late, so back-to-back uploads pile up past 256 MB. `collect` frees them first;
 * it exists only under `--expose-gc` (the Dockerfile).
 */
export function createUploadBudget(collect: (() => void) | undefined = globalThis.gc) {
  let inFlightBytes = 0;
  let wakeBytes = 0;
  let largeReading = false;
  let heldCount = 0;
  /** More than one only when a handler takes back the room of a body already in memory. */
  let heldAlone = 0;
  const waiting = new Set<Waiter>();
  const reservations = new WeakMap<FastifyRequest, Reservation>();
  const holding = new Set<Reservation>();

  const load = () => ({
    alone: heldAlone,
    count: heldCount,
    bytes: inFlightBytes,
    wakeBytes,
    reading: largeReading,
  });
  const fits = (r: Reservation, held = load()) =>
    held.alone === 0 &&
    held.count < HELD_COUNT_LIMIT &&
    !(r.alone && held.count > 0) &&
    held.bytes + r.bytes <= HELD_LIMIT &&
    (!r.wake || held.wakeBytes + r.bytes <= WAKE_PHOTO_HELD_LIMIT) &&
    !(r.reading && held.reading);
  /** Marks a request that does not get in now, but would without its user's other uploads. */
  const noteOwnBlock = (r: Reservation) => {
    if (r.blockedByOwn || r.user === undefined) return;
    const rest = load();
    for (const other of holding) {
      if (other.user !== r.user) continue;
      if (other.alone) rest.alone -= 1;
      rest.count -= 1;
      rest.bytes -= other.bytes;
      if (other.wake) rest.wakeBytes -= other.bytes;
      if (other.reading) rest.reading = false;
    }
    const othersAloneWaiting = [...waiting].some(
      ({ reservation: w }) => w !== r && w.alone && w.user !== r.user,
    );
    r.blockedByOwn = !othersAloneWaiting && fits(r, rest);
  };
  const hold = (r: Reservation) => {
    r.held = true;
    holding.add(r);
    heldCount += 1;
    if (r.alone) heldAlone += 1;
    inFlightBytes += r.bytes;
    if (r.wake) wakeBytes += r.bytes;
    if (r.reading) largeReading = true;
  };
  /** An upload to be held alone must not be overtaken, or it would never find the budget empty. */
  const aloneWaiting = () => [...waiting].some((w) => w.reservation.alone);
  const admitWaiting = () => {
    for (const waiter of waiting) {
      if (!fits(waiter.reservation)) {
        noteOwnBlock(waiter.reservation);
        if (waiter.reservation.alone) break;
        continue;
      }
      waiting.delete(waiter);
      waiter.admit();
    }
  };
  const decoded = (r: Reservation) => {
    if (!r.held || !r.reading) return;
    r.reading = false;
    largeReading = false;
    admitWaiting();
  };
  const release = (r: Reservation) => {
    if (!r.held) return;
    r.held = false;
    holding.delete(r);
    heldCount -= 1;
    if (r.alone) heldAlone -= 1;
    inFlightBytes -= r.bytes;
    if (r.wake) wakeBytes -= r.bytes;
    if (r.reading) largeReading = false;
    admitWaiting();
  };
  /** True once the room is held; false when none came in time or the caller went away. */
  const room = (r: Reservation, reply: FastifyReply, maxWaitMs: number): Promise<boolean> => {
    if (fits(r) && !aloneWaiting()) {
      hold(r);
      return Promise.resolve(true);
    }
    noteOwnBlock(r);
    return new Promise((resolve) => {
      const settle = (admitted: boolean) => {
        clearTimeout(timer);
        reply.raw.off("close", giveUp);
        waiting.delete(waiter);
        resolve(admitted);
        // Those waiting behind it need not wait for another upload to end.
        if (!admitted && r.alone) admitWaiting();
      };
      const giveUp = () => {
        noteOwnBlock(r);
        settle(false);
      };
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
    route({
      maxWaitMs,
      tooLarge,
      wake = false,
      aloneAbove = Infinity,
    }: {
      maxWaitMs: number;
      tooLarge: string;
      /** Wake photos have their own, smaller share. */
      wake?: boolean;
      /**
       * A body over this size may need a decode that takes most of the container's memory
       * (ADR 0157), so it is held with no other upload.
       */
      aloneAbove?: number;
    }) {
      return {
        bodyLimit: UPLOAD_BODY_LIMIT,
        onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
          // Without a declared size the body may be as large as the route allows.
          const bytes = Number(req.headers["content-length"] ?? UPLOAD_BODY_LIMIT);
          // Over the route limit nothing is kept: the body is refused with 413.
          if (bytes > UPLOAD_BODY_LIMIT || reply.raw.destroyed) return;
          const large = bytes >= LARGE_FROM_BYTES;
          const user = req.headers["x-user-id"];
          const reservation = {
            user: typeof user === "string" && user !== "" ? user : undefined,
            blockedByOwn: false,
            bytes,
            wake,
            reading: large,
            alone: bytes > aloneAbove,
            held: false,
            started: false,
          };
          if (!(await room(reservation, reply, maxWaitMs))) {
            if (reservation.blockedByOwn) reply.header(BUSY_CAUSE_HEADER, "own");
            return reply
              .code(503)
              .header("retry-after", String(RETRY_AFTER_SECONDS))
              .send({ ok: false, error: "busy" });
          }
          reservations.set(req, reservation);
          if (collect && large) {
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
     * Called by the handler before its first await. The room stays held until `release`, also when
     * the caller has gone: the buffers live as long as the handler.
     */
    start(req: FastifyRequest): UploadRoom {
      const reservation = reservations.get(req);
      if (!reservation) return { decoded: () => {}, release: () => {} };
      reservation.started = true;
      // Given back by a close just before the handler ran: the body is in memory all the same.
      if (!reservation.held) {
        reservation.reading = false;
        hold(reservation);
      }
      return { decoded: () => decoded(reservation), release: () => release(reservation) };
    },
  };
}
