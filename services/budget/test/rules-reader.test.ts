import { describe, expect, it } from "vitest";
import { createWeekFaultReader } from "../src/rules-reader";

const answer = (status: number, body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("createWeekFaultReader", () => {
  it("reads the weeks of the user and names the issued amount penaltyVnd", async () => {
    const calls: { url: string; user: string }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, user: (init.headers as Record<string, string>)["x-user-id"]! });
      return new Response(
        JSON.stringify({
          ok: true,
          data: { weeks: [{ weekId: "w", firstDay: "2026-11-02", points: 4, issuedVnd: 50_000 }] },
        }),
      );
    }) as unknown as typeof fetch;
    const read = createWeekFaultReader({ rulesUrl: "http://rules", fetchFn });
    expect(await read("u1")).toEqual([{ firstDay: "2026-11-02", points: 4, penaltyVnd: 50_000 }]);
    expect(calls).toEqual([{ url: "http://rules/weekly-penalties", user: "u1" }]);
  });

  it.each([
    ["a refusal", answer(503, { ok: false })],
    ["a body that is not ok", answer(200, { ok: false })],
    ["no list", answer(200, { ok: true, data: {} })],
    [
      "a week with a fractional amount",
      answer(200, {
        ok: true,
        data: { weeks: [{ firstDay: "2026-11-02", points: 1, issuedVnd: 1.5 }] },
      }),
    ],
  ])("throws on %s", async (_name, fetchFn) => {
    await expect(
      createWeekFaultReader({ rulesUrl: "http://rules", fetchFn })("u1"),
    ).rejects.toThrow();
  });
});
