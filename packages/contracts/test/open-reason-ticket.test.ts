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

  it("accepts the signal of the ticket and rejects one that opens no ticket", () => {
    const ticket = { id: "t1", answerBy: "2026-12-16T03:00:00.000Z" };
    for (const signal of ["heartbeat_lost", "camera_off", "no_face", "tab_away", "late_start"]) {
      const res = parse({ ticket: { ...ticket, signal } });
      expect(res.success && res.data.ok && res.data.data.ticket).toEqual({ ...ticket, signal });
    }
    expect(parse({ ticket: { ...ticket, signal: "yawn" } }).success).toBe(false);
  });
});
