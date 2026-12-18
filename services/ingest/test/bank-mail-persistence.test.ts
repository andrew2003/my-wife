import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "@my-wife/service-kit";
import { openForwardingStores, type BankMailSetting } from "../src/index";

const url = process.env.DATABASE_URL;

const setting: BankMailSetting = {
  userId: "u1",
  bankAccountId: "acc-1",
  bankBin: "970400",
  senderKey: "bank",
  senderAddress: "alerts@bank.test",
  bankAccountHint: "1234",
  expectMail: true,
  testState: "waiting",
  testStartedAt: "2026-11-26T04:00:00.000Z",
};

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("bank-mail settings store (PostgreSQL)", () => {
  const clear = async () => {
    const handle = createDb(url!);
    await handle.db.execute(sql.raw("DELETE FROM ingest.bank_mail_setting"));
    await handle.close();
  };
  beforeAll(async () => {
    await (await openForwardingStores(url!)).close();
    await clear();
  });
  afterAll(clear);

  it("keeps the settings across a restart, per user", async () => {
    const first = await openForwardingStores(url!);
    await first.bankMail.save({ ...setting, testState: "never_tested" });
    await first.bankMail.save(setting);
    await first.close();

    const second = await openForwardingStores(url!);
    expect(await second.bankMail.find("u1", "acc-1")).toEqual(setting);
    expect(await second.bankMail.listByUser("u1")).toEqual([setting]);
    expect(await second.bankMail.find("u2", "acc-1")).toBeNull();
    expect(await second.bankMail.listByUser("u2")).toEqual([]);
    await second.close();
  });

  it("lets only one caller claim a read", async () => {
    const stores = await openForwardingStores(url!);
    await stores.bankMail.save(setting);
    const readAt = new Date("2026-11-26T04:01:00.000Z");
    const claims = await Promise.all([
      stores.bankMail.claimRead(setting, readAt),
      stores.bankMail.claimRead(setting, readAt),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await stores.bankMail.find("u1", "acc-1")).toMatchObject({
      testState: "read",
      testReadAt: readAt.toISOString(),
    });
    // A claim for an earlier start of the check claims nothing.
    await stores.bankMail.save({ ...setting, testStartedAt: "2026-11-26T05:00:00.000Z" });
    expect(await stores.bankMail.claimRead(setting, readAt)).toBe(false);
    // Saving the restarted check forgets the earlier read time.
    expect(await stores.bankMail.find("u1", "acc-1")).not.toHaveProperty("testReadAt");
    await stores.close();
  });

  it("keeps the memo of the read, and drops it with the claim", async () => {
    const stores = await openForwardingStores(url!);
    await stores.bankMail.save(setting);
    const readAt = new Date("2026-11-26T04:01:00.000Z");
    await stores.bankMail.claimRead(setting, readAt, "MW AU");
    expect(await stores.bankMail.find("u1", "acc-1")).toMatchObject({ testReadMemo: "MW AU" });
    await stores.bankMail.releaseRead(setting);
    expect(await stores.bankMail.find("u1", "acc-1")).toEqual(setting);
    await stores.bankMail.claimRead(setting, readAt, "MW AU");
    await stores.bankMail.save(setting);
    expect(await stores.bankMail.find("u1", "acc-1")).toEqual(setting);
    await stores.close();
  });

  it("expires only the waiting check it was given", async () => {
    const stores = await openForwardingStores(url!);
    const restarted = { ...setting, testStartedAt: "2026-11-26T06:00:00.000Z" };
    await stores.bankMail.save(restarted);
    await stores.bankMail.expireCheck(setting, "check_forwarding_filter");
    expect(await stores.bankMail.find("u1", "acc-1")).toEqual(restarted);
    await stores.bankMail.claimRead(restarted, new Date("2026-11-26T06:01:00.000Z"));
    await stores.bankMail.expireCheck(restarted, "check_forwarding_filter");
    expect(await stores.bankMail.find("u1", "acc-1")).toMatchObject({ testState: "read" });
    await stores.bankMail.save(restarted);
    await stores.bankMail.expireCheck(restarted, "check_forwarding_filter");
    expect(await stores.bankMail.find("u1", "acc-1")).toEqual({
      ...restarted,
      testState: "failed",
      testHint: "check_forwarding_filter",
    });
    await stores.close();
  });

  it("releases only its own claim, and only the test state", async () => {
    const stores = await openForwardingStores(url!);
    const failed: BankMailSetting = {
      ...setting,
      testState: "failed",
      testHint: "check_forwarding_filter",
    };
    await stores.bankMail.save(failed);
    await stores.bankMail.claimRead(failed, new Date("2026-11-26T04:01:00.000Z"));
    const claimed = await stores.bankMail.find("u1", "acc-1");
    await stores.bankMail.save({ ...claimed!, expectMail: false });
    await stores.bankMail.releaseRead(failed);
    expect(await stores.bankMail.find("u1", "acc-1")).toEqual({ ...failed, expectMail: false });

    const restarted = { ...setting, testStartedAt: "2026-11-26T07:00:00.000Z" };
    await stores.bankMail.save(restarted);
    await stores.bankMail.releaseRead(failed);
    expect(await stores.bankMail.find("u1", "acc-1")).toEqual(restarted);
    await stores.close();
  });

  it("isolates users with row-level security", async () => {
    const stores = await openForwardingStores(url!);
    await stores.bankMail.save(setting);
    await stores.close();
    const handle = createDb(url!);
    const seen = await handle.db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE ingest_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', 'somebody-else', true)`);
      return (await tx.execute(sql.raw("SELECT * FROM ingest.bank_mail_setting"))).rows;
    });
    expect(seen).toEqual([]);
    await handle.close();
  });
});
