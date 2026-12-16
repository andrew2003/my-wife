import { describe, expect, it } from "vitest";
import { OpenReasonTicketResponseSchema } from "../src";

const parse = (data: unknown) => OpenReasonTicketResponseSchema.safeParse({ ok: true, data });

describe("OpenReasonTicketResponseSchema", () => {
  it("accepts no ticket and an open ticket", () => {
    expect(parse({ ticket: null }).success).toBe(true);
    expect(parse({ ticket: { id: "t1", answerBy: "2026-12-16T03:00:00.000Z" } }).success).toBe(true);
  });

  it("rejects a missing ticket field and a ticket without a deadline", () => {
    expect(parse({}).success).toBe(false);
    expect(parse({ ticket: { id: "t1" } }).success).toBe(false);
  });
});
