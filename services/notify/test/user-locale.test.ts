import { describe, expect, it } from "vitest";
import { createUserLocaleReader } from "../src/channels/user-locale";

describe("user locale reader", () => {
  it("reads the profile language from identity for that user", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const read = createUserLocaleReader("http://identity", (async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ ok: true, data: { locale: "en" } }));
    }) as typeof fetch);
    expect(await read("u1")).toBe("en");
    expect(calls[0]!.url).toBe("http://identity/profile/locale");
    expect(calls[0]!.init?.headers).toEqual({ "x-user-id": "u1" });
  });

  it.each([
    ["an error status", new Response("{}", { status: 500 })],
    ["an unknown language", new Response(JSON.stringify({ data: { locale: "fr" } }))],
  ])("throws on %s", async (_name, response) => {
    const read = createUserLocaleReader("http://identity", (async () => response) as typeof fetch);
    await expect(read("u1")).rejects.toThrow();
  });
});
