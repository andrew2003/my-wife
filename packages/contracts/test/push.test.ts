import { describe, expect, it } from "vitest";
import { PushPublicKeyResponseSchema, PushSubscriptionResponseSchema } from "../src";

describe("web push route schemas", () => {
  it("accepts the public key, the saved id and the refusals", () => {
    expect(
      PushPublicKeyResponseSchema.safeParse({ ok: true, data: { publicKey: "BAb" } }).success,
    ).toBe(true);
    expect(PushSubscriptionResponseSchema.safeParse({ ok: true, data: { id: "p1" } }).success).toBe(
      true,
    );
    const refusal = { ok: false, error: { code: "notify.push_unavailable" } };
    expect(PushPublicKeyResponseSchema.safeParse(refusal).success).toBe(true);
    expect(PushSubscriptionResponseSchema.safeParse(refusal).success).toBe(true);
  });

  it("never carries a private key", () => {
    const parsed = PushPublicKeyResponseSchema.parse({
      ok: true,
      data: { publicKey: "BAb", privateKey: "secret" },
    });
    expect(JSON.stringify(parsed)).not.toContain("secret");
  });
});
