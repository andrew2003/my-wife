import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import nextConfig from "../next.config.mjs";

/** The gateway's evidence upload limit, read from its source so the two cannot drift apart. */
function gatewayLimit(): number {
  const source = readFileSync(
    new URL("../../../services/gateway/src/app.ts", import.meta.url),
    "utf8",
  );
  const found = /const EVIDENCE_BODY_LIMIT = (\d+) \* 1024 \* 1024;/.exec(source);
  if (!found) throw new Error("EVIDENCE_BODY_LIMIT not found in the gateway");
  return Number(found[1]) * 1024 * 1024;
}

describe("web proxy body limit", () => {
  // Next cuts a proxied body at this size (10 MiB by default) without refusing the request.
  it("is at least the gateway's evidence upload limit", () => {
    const configured = nextConfig.experimental?.middlewareClientMaxBodySize;
    expect(configured).toBeGreaterThanOrEqual(gatewayLimit());
  });
});
