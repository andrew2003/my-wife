import { describe, expect, it } from "vitest";
import { createSettingsReader } from "../src/settings";

describe("createSettingsReader", () => {
  it("reads the user's settings from identity with the x-user-id header", async () => {
    const calls: unknown[] = [];
    const fetchFn = (async (url: string, init: { headers: Record<string, string> }) => {
      calls.push([url, init.headers["x-user-id"]]);
      const values = { "routine.wake.time": "06:30" };
      return new Response(JSON.stringify({ ok: true, data: { values } }));
    }) as unknown as typeof fetch;
    const read = createSettingsReader(() => "http://identity", fetchFn);
    expect(await read("u1")).toEqual({ "routine.wake.time": "06:30" });
    expect(calls).toEqual([["http://identity/settings", "u1"]]);
  });

  it("falls back to an empty object when identity fails", async () => {
    const fetchFn = (async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    expect(await createSettingsReader("http://identity", fetchFn)("u1")).toEqual({});
  });

  it.each([
    ["an error status", async () => new Response("", { status: 500 })],
    ["a network failure", async () => Promise.reject(new Error("down"))],
    ["a body without values", async () => new Response(JSON.stringify({ ok: false }))],
  ])("throws on %s when the caller must not act on defaults", async (_name, impl) => {
    const read = createSettingsReader("http://identity", impl as unknown as typeof fetch, {
      strict: true,
    });
    await expect(read("u1")).rejects.toThrow("schedule.settings_unavailable");
  });
});

describe("createSettingsReader when identity hangs", () => {
  /** Answers only when the request is aborted, as a hung connection would. */
  const hanging = ((_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as unknown as typeof fetch;

  it("gives up and falls back to an empty object", async () => {
    const read = createSettingsReader("http://identity", hanging, { timeoutMs: 20 });
    expect(await read("u1")).toEqual({});
  });

  it("gives up and throws when the caller must not act on defaults", async () => {
    const read = createSettingsReader("http://identity", hanging, { strict: true, timeoutMs: 20 });
    await expect(read("u1")).rejects.toThrow("schedule.settings_unavailable");
  });
});
