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
 * Route options for the photo upload. The bodies held at one time, over all users, are one of the
 * largest or several of the usual size; a request that does not fit is refused before it is read.
 */
export function wakePhotoUploadGuard() {
  let inFlightBytes = 0;
  return {
    bodyLimit: WAKE_PHOTO_BODY_LIMIT,
    onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
      // Without a declared size the body may be as large as the route allows.
      const declared = Number(req.headers["content-length"] ?? WAKE_PHOTO_BODY_LIMIT);
      // Over the route limit nothing is kept: the body is refused with 413.
      if (declared > WAKE_PHOTO_BODY_LIMIT || reply.raw.destroyed) return;
      if (inFlightBytes + declared > WAKE_PHOTO_BODY_LIMIT)
        return reply.code(503).send({ ok: false, error: "busy" });
      inFlightBytes += declared;
      reply.raw.once("close", () => (inFlightBytes -= declared));
    },
    errorHandler: (error: { code?: string }, _req: FastifyRequest, reply: FastifyReply) => {
      if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE")
        return reply.code(413).send({ ok: false, error: "photo_too_large" });
      // Anything else goes to the app's handler.
      throw error;
    },
  };
}
