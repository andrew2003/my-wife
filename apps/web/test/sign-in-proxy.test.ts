import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { parse } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gatewayRewrites } from "../lib/gateway-url.mjs";

// The proxy `next start` runs for a rewrite to another origin.
const { proxyRequest } = createRequire(import.meta.url)(
  "next/dist/server/lib/router-utils/proxy-request",
) as { proxyRequest: (req: unknown, res: unknown, url: unknown) => Promise<unknown> };

let gateway: Server;
let web: Server;
let seen: IncomingMessage | undefined;

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );

beforeAll(async () => {
  gateway = createServer((req, res) => {
    seen = req;
    res.writeHead(302, {
      location: "http://web.test/onboarding",
      "set-cookie": ["mw_session=s; Path=/; HttpOnly", "mw_oauth=; Path=/; Max-Age=0"],
    });
    res.end();
  });
  const gatewayPort = await listen(gateway);
  const [rule] = gatewayRewrites({ GATEWAY_URL: `http://127.0.0.1:${gatewayPort}` });
  web = createServer((req, res) => {
    const target = rule!.destination.replace("/api/:path*", req.url!);
    void proxyRequest(req, res, parse(target, true));
  });
  await listen(web);
});

afterAll(() => {
  web.close();
  gateway.close();
});

describe("the /api proxy of the sign-in callback", () => {
  it("passes the query and cookie up, and the 302 and both cookies back", async () => {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      request(
        {
          host: "127.0.0.1",
          port: (web.address() as AddressInfo).port,
          path: "/api/auth/google/callback?code=fake%3Aan%40example.test&state=abc",
          headers: { cookie: "mw_oauth=sealed" },
        },
        resolve,
      )
        .on("error", reject)
        .end();
    });
    response.resume();

    // Next re-encodes the query, so compare the decoded values the gateway reads.
    const forwarded = new URL(seen?.url ?? "", "http://gateway.test");
    expect(forwarded.pathname).toBe("/api/auth/google/callback");
    expect(Object.fromEntries(forwarded.searchParams)).toEqual({
      code: "fake:an@example.test",
      state: "abc",
    });
    expect(seen?.headers.cookie).toBe("mw_oauth=sealed");
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://web.test/onboarding");
    expect(response.headers["set-cookie"]).toEqual([
      "mw_session=s; Path=/; HttpOnly",
      "mw_oauth=; Path=/; Max-Age=0",
    ]);
  });
});
