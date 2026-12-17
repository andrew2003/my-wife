import { describe, expect, it } from "vitest";
import { createConsentReader } from "../src/index";

describe("consent reader", () => {
  it("asks identity for the user's consent", async () => {
    const seen: [string, unknown][] = [];
    const read = createConsentReader({
      identityUrl: () => "http://identity",
      kind: "google_sync",
      fetch: async (url, init) => {
        seen.push([url, init.headers]);
        return Response.json({ ok: true, data: { kind: "google_sync", granted: true } });
      },
    });
    expect(await read("u1")).toBe(true);
    expect(seen).toEqual([["http://identity/consents/google_sync/check", { "x-user-id": "u1" }]]);
  });

  it.each([
    async () => Response.json({ ok: true, data: { granted: false } }),
    async () => new Response("down", { status: 500 }),
    async () => {
      throw new Error("unreachable");
    },
  ])("is closed when identity does not confirm", async (fetch) => {
    const read = createConsentReader({
      identityUrl: "http://identity",
      kind: "google_sync",
      fetch,
    });
    expect(await read("u1")).toBe(false);
  });
});
