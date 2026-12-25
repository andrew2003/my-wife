import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import nextConfig from "../next.config.mjs";
import { createApiProxy } from "../lib/api-proxy";

const MIB = 1024 * 1024;

/** A transport limit in MiB, read from the source so the layers cannot drift apart. */
function limitIn(path: string, declaration: RegExp): number {
  const source = readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  const found = declaration.exec(source);
  if (!found) throw new Error(`no upload limit found in ${path}`);
  return Number(found[1]) * MIB;
}

const gatewayLimit = () =>
  limitIn("services/gateway/src/app.ts", /const EVIDENCE_BODY_LIMIT = (\d+) \* 1024 \* 1024;/);
const rulesLimit = () =>
  limitIn("services/rules/src/app.ts", /evidenceBodyLimitBytes \?\? (\d+) \* 1024 \* 1024;/);

describe("web proxy body limit", () => {
  // Next cuts a proxied body at this size (10 MiB by default) without refusing the request.
  it("is at least the gateway's evidence upload limit", () => {
    const configured = nextConfig.experimental?.middlewareClientMaxBodySize;
    expect(configured).toBeGreaterThanOrEqual(gatewayLimit());
  });
});

describe("web proxy and the evidence answer", () => {
  // No session, so nothing is sent on: 401 means the size passed, 413 that it was refused.
  const statusFor = async (bytes: number) => {
    const request = new Request("http://web/api/faults/f1/answer", {
      method: "POST",
      headers: { "content-length": String(bytes) },
      body: "x",
    });
    return (await createApiProxy({ gatewayUrl: "http://gateway" })(request)).status;
  };

  it("passes every size the gateway and rules take (#1821)", async () => {
    expect(rulesLimit()).toBe(gatewayLimit());
    expect(await statusFor(gatewayLimit() + 1)).toBe(401);
  });
});
