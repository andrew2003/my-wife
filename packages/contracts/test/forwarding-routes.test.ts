import { describe, expect, it } from "vitest";
import { ForwardingPendingResponseSchema } from "../src/index";

describe("forwarding pending response", () => {
  it.each([
    [{ pendingConfirmationCode: null, confirmationLink: null, confirmationExpiresAt: null }],
    [
      {
        pendingConfirmationCode: "482913771",
        confirmationLink: "https://mail-settings.google.com/mail/vf-1",
        confirmationExpiresAt: "2026-11-27T04:00:00.000Z",
      },
    ],
  ])("accepts %j", (data) => {
    expect(ForwardingPendingResponseSchema.safeParse({ ok: true, data }).success).toBe(true);
  });

  it.each([
    [{ pendingConfirmationCode: "1234" }],
    [{ pendingConfirmationCode: null, confirmationLink: null, confirmationExpiresAt: "soon" }],
  ])("refuses %j", (data) => {
    expect(ForwardingPendingResponseSchema.safeParse({ ok: true, data }).success).toBe(false);
  });
});
