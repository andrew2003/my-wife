import { describe, expect, it } from "vitest";
import { BudgetUnavailableError, createBudgetClient } from "../src/budget-client";
import { createIdentityClient } from "../src/identity-client";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const account = {
  id: "acc-1",
  name: "Daily",
  code: "AU",
  kind: "spending",
  bankBin: "970400",
  holderName: "NGUYEN VAN MAU",
  mailSender: "alerts@bank.example",
  mailSubjectKeyword: "Balance",
  emailNotificationsConfirmed: false,
  accountNumberMasked: "******0101",
};

describe("internal reads of ingest", () => {
  it("reads the user's own accounts from budget", async () => {
    const calls: [string, Record<string, string>][] = [];
    const client = createBudgetClient({
      budgetUrl: () => "http://budget.test",
      fetch: async (url, init) => {
        calls.push([url, init.headers]);
        return json({ ok: true, data: { accounts: [account] } });
      },
    });
    expect(await client.list("user-1")).toEqual([account]);
    expect(calls).toEqual([["http://budget.test/budget/accounts", { "x-user-id": "user-1" }]]);
  });

  it.each([
    ["an error status", async () => json({}, 500)],
    ["a malformed answer", async () => json({ ok: true, data: {} })],
    [
      "no answer",
      async () => {
        throw new Error("refused");
      },
    ],
  ])("throws on %s instead of guessing", async (_n, fetch) => {
    const client = createBudgetClient({ budgetUrl: "http://budget.test", fetch });
    await expect(client.list("user-1")).rejects.toThrow(BudgetUnavailableError);
  });

  it("reads the user's test-read timeout from identity", async () => {
    const client = createIdentityClient({
      identityUrl: "http://identity.test",
      fetch: async () =>
        json({ ok: true, data: { values: { "ingest.test_read_timeout_minutes": 45 } } }),
    });
    expect(await client.testReadTimeoutMinutes("user-1")).toBe(45);
  });
});
