import { resolveBuildOutput } from "./lib/build-output.mjs";
import { gatewayRewrites } from "./lib/gateway-url.mjs";

/**
 * Browser calls go to the web origin; `/api/*` is proxied to the gateway
 * (the session cookie travels with the request). The target comes from
 * `GATEWAY_URL` and defaults to http://localhost:4000.
 * @type {import('next').NextConfig}
 */
export default {
  output: resolveBuildOutput(process.env),
  transpilePackages: ["@my-wife/contracts"],
  experimental: {
    // `forbidden()`: `/admin` answers 403 to a signed-in user who is not an administrator.
    authInterrupts: true,
    // Where the middleware or a rewrite handles a body, Next cuts it at this size (10 MiB by
    // default). Kept above the gateway's 54 MiB upload limit, so that nothing is cut silently.
    middlewareClientMaxBodySize: 56 * 1024 * 1024,
  },
  async rewrites() {
    // Only requests without a body: Next holds the body of a rewritten request in memory, up to
    // `middlewareClientMaxBodySize`. The others fall through to `app/api/[...path]`.
    return gatewayRewrites(process.env).map((rule) => ({
      ...rule,
      missing: [
        { type: "header", key: "content-length" },
        { type: "header", key: "transfer-encoding" },
      ],
    }));
  },
};
