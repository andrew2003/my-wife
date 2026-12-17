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
