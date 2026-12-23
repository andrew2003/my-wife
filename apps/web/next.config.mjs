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
    // The `/api/*` proxy cuts a body at this size (10 MiB by default). Above the gateway's 48 MiB
    // upload limit, so that the gateway is the one that refuses a larger body.
    middlewareClientMaxBodySize: 50 * 1024 * 1024,
  },
  async rewrites() {
    return gatewayRewrites(process.env);
  },
};
