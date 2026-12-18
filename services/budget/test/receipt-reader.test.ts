import { describe, expect, it } from "vitest";
import { createReceiptReader, createReceiptStateReader } from "../src/receipt-reader";

const RECEIPT = {
  receiptId: "r/1",
  bankTransactionRef: "FT-1",
  bankAccountHint: "MAIN",
  direction: "out",
  amountVnd: 90_000,
  currency: "VND",
  counterparty: null,
  memo: "SECRET MEMO",
  occurredAt: "2026-03-05T10:00:00.000Z",
  source: "llm",
  fxProvisional: false,
};

const answering =
  (status: number, body: unknown): typeof fetch =>
  async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

const ok = (receipt: unknown) => ({ ok: true, data: { state: "needs_confirmation", receipt } });

const reader = (fetchFn: typeof fetch, timeoutMs?: number) =>
  createReceiptReader({ ingestUrl: "http://ingest:4003", fetchFn, timeoutMs });

describe("receipt reader (#993)", () => {
  it("reads the facts of the user's own receipt from ingest", async () => {
    const calls: { url: string; headers: unknown }[] = [];
    const read = reader(async (url, init) => {
      calls.push({ url: String(url), headers: init?.headers });
      return new Response(JSON.stringify(ok(RECEIPT)));
    });

    await expect(read("u1", "r/1")).resolves.toEqual({
      bankTransactionRef: "FT-1",
      bankAccountHint: "MAIN",
      direction: "out",
      amountVnd: 90_000,
      occurredAt: "2026-03-05T10:00:00.000Z",
      memo: "SECRET MEMO",
      counterparty: null,
    });
    expect(calls).toEqual([
      { url: "http://ingest:4003/receipts/r%2F1", headers: { "x-user-id": "u1" } },
    ]);
  });

  it.each<[string, typeof fetch]>([
    ["has no facts yet", answering(404, { ok: false, error: { code: "not_found" } })],
    ["fails", answering(500, "boom")],
    ["is unreachable", async () => Promise.reject(new TypeError("fetch failed"))],
    ["answers no JSON", answering(200, "<html>")],
    ["answers not ok", answering(200, { ok: false })],
    ["answers another receipt", answering(200, ok({ ...RECEIPT, receiptId: "r2" }))],
    ["gives a fractional amount", answering(200, ok({ ...RECEIPT, amountVnd: 1.5 }))],
    ["gives a negative amount", answering(200, ok({ ...RECEIPT, amountVnd: -1 }))],
    ["gives a text amount", answering(200, ok({ ...RECEIPT, amountVnd: "90000" }))],
    ["gives no reference", answering(200, ok({ ...RECEIPT, bankTransactionRef: "" }))],
  ])("rejects when ingest %s, without mail content in the error", async (_name, fetchFn) => {
    const error = await reader(fetchFn)("u1", "r/1").then(
      () => undefined,
      (err: unknown) => err as Error,
    );

    expect(error?.message).toMatch(/^receipt facts not readable/);
    expect(`${error?.message} ${error?.stack} ${String(error?.cause)}`).not.toContain("SECRET");
  });

  it("gives up on an ingest that never answers", async () => {
    const hanging: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });

    await expect(reader(hanging, 20)("u1", "r/1")).rejects.toThrow("receipt facts not readable");
  });
});

describe("receipt state reader (B-86)", () => {
  const stateReader = (fetchFn: typeof fetch) =>
    createReceiptStateReader({ ingestUrl: "http://ingest:4003", fetchFn });

  it("returns the state, the facts and the template of the receipt", async () => {
    const body = ok({ ...RECEIPT, receiptId: "r/1", templateId: "tpl-1", templateVersion: 1 });
    await expect(stateReader(answering(200, body))("u1", "r/1")).resolves.toMatchObject({
      state: "needs_confirmation",
      facts: { amountVnd: 90_000, direction: "out", memo: "SECRET MEMO" },
      templateId: "tpl-1",
    });
  });

  it("returns nothing for a receipt ingest has no facts for", async () => {
    const body = { ok: false, error: { code: "not_found" } };
    await expect(stateReader(answering(404, body))("u1", "r/1")).resolves.toBeUndefined();
  });

  it("throws, without echoing the answer, when it cannot be read", async () => {
    await expect(stateReader(answering(200, "SECRET MEMO"))("u1", "r/1")).rejects.toThrow(
      /not readable/,
    );
    await expect(stateReader(answering(500, {}))("u1", "r/1")).rejects.not.toThrow(/SECRET/);
  });
});
