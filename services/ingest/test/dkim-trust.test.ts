import { describe, expect, it } from "vitest";
import { createMailauthVerifier, type DnsResolver } from "../src/dkim";
import { createDkimResolver, type DkimEnvironment } from "../src/dkim-trust";
import { buildMail, TEST_DKIM_RECORDS } from "./fixtures";

const notFound: DnsResolver = async (name) => {
  const err = new Error(`ENOTFOUND ${name}`) as Error & { code: string };
  err.code = "ENOTFOUND";
  throw err;
};

const verdictFor = async (env: DkimEnvironment) => {
  const resolver = createDkimResolver({ env, testRecords: TEST_DKIM_RECORDS, fallback: notFound });
  return createMailauthVerifier(resolver)(await buildMail());
};

describe("test-only DKIM key", () => {
  it("signs generated mail and is trusted in the test environment", async () => {
    expect((await verdictFor("test")).result).toBe("pass");
  });

  it.each<DkimEnvironment>(["production", "development"])("is not trusted in %s", async (env) => {
    expect((await verdictFor(env)).result).not.toBe("pass");
  });

  it("falls through to the real resolver for every other name", async () => {
    const seen: string[] = [];
    const resolver = createDkimResolver({
      env: "test",
      testRecords: TEST_DKIM_RECORDS,
      fallback: async (name) => {
        seen.push(name);
        return [["v=DKIM1; p=real"]];
      },
    });
    expect(await resolver("other._domainkey.real-bank.example", "TXT")).toEqual([
      ["v=DKIM1; p=real"],
    ]);
    expect(seen).toEqual(["other._domainkey.real-bank.example"]);
  });

  it("never serves test records in production even for the test names", async () => {
    const resolver = createDkimResolver({
      env: "production",
      testRecords: TEST_DKIM_RECORDS,
      fallback: notFound,
    });
    const [name] = Object.keys(TEST_DKIM_RECORDS);
    await expect(resolver(name!, "TXT")).rejects.toThrow(/ENOTFOUND/);
  });
});
