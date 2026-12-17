import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "@my-wife/service-kit";
import { openForwardingStores } from "../src/index";

const url = process.env.DATABASE_URL;
const NOW = new Date("2026-11-26T04:00:00.000Z");

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("forwarding stores (PostgreSQL)", () => {
  const clear = async () => {
    const handle = createDb(url!);
    await handle.db.execute(sql.raw("DELETE FROM ingest.forwarding_address"));
    await handle.db.execute(sql.raw("DELETE FROM ingest.forwarding_confirmation"));
    await handle.close();
  };
  beforeAll(async () => {
    await (await openForwardingStores(url!)).close();
    await clear();
  });
  afterAll(clear);

  it("keeps the address and the pending code across a restart", async () => {
    const first = await openForwardingStores(url!);
    expect(await first.addresses.claimToken("u1", "aaa111", NOW)).toBe("aaa111");
    expect(await first.addresses.claimToken("u1", "bbb222", NOW)).toBe("aaa111");
    const pending = {
      code: "482913771",
      link: null,
      expiresAt: "2026-11-27T04:00:00.000Z",
    };
    await first.forwarding.savePending("u1", { ...pending, code: "111111111" });
    await first.forwarding.savePending("u1", pending);
    await first.close();

    const second = await openForwardingStores(url!);
    expect(await second.addresses.claimToken("u1", "ccc333", NOW)).toBe("aaa111");
    expect(await second.addresses.findUserByToken("aaa111")).toBe("u1");
    expect(await second.addresses.findUserByToken("bbb222")).toBeNull();
    expect(await second.forwarding.findPending("u1", NOW)).toEqual(pending);
    expect(await second.forwarding.findPending("u2", NOW)).toBeNull();
    const later = new Date("2026-11-27T04:00:00.001Z");
    expect(await second.forwarding.findPending("u1", later)).toBeNull();
    await second.close();
  });

  it("isolates users with row-level security", async () => {
    const stores = await openForwardingStores(url!);
    await stores.addresses.claimToken("u-rls", "ddd444", NOW);
    await stores.close();
    const handle = createDb(url!);
    const seen = await handle.db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE ingest_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', 'somebody-else', true)`);
      return (await tx.execute(sql.raw("SELECT * FROM ingest.forwarding_address"))).rows;
    });
    expect(seen).toEqual([]);
    await handle.close();
  });
});
