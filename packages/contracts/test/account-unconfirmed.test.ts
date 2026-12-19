import { describe, expect, it } from "vitest";
import { AccountUnconfirmedDetailsSchema } from "../src";

describe("details of budget.account_unconfirmed", () => {
  it("names the accounts without confirmed bank mail", () => {
    expect(AccountUnconfirmedDetailsSchema.parse({ accountIds: ["a1", "a2"] })).toEqual({
      accountIds: ["a1", "a2"],
    });
    expect(AccountUnconfirmedDetailsSchema.safeParse({}).success).toBe(false);
    expect(AccountUnconfirmedDetailsSchema.safeParse({ accountIds: [""] }).success).toBe(false);
  });
});
