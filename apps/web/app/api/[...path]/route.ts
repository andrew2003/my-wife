import { createApiProxy } from "../../../lib/api-proxy";

/**
 * `/api/*` requests that carry a body. Next holds the body of a rewritten request in memory, so
 * the rewrite in `next.config.mjs` leaves these to this handler, which streams them.
 */
const proxy = createApiProxy();

export const dynamic = "force-dynamic";
export {
  proxy as DELETE,
  proxy as GET,
  proxy as HEAD,
  proxy as OPTIONS,
  proxy as PATCH,
  proxy as POST,
  proxy as PUT,
};
