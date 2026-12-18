import { describe, expect, it } from "vitest";
import { SETTINGS } from "@my-wife/contracts";
import { purgeExpiredMail, type RetentionDeps } from "../src/retention";
import { MemoryIngestStore, type RawMail, type ReceiptRecord } from "../src/store";

const DAY_MS = 86_400_000;
const NOW = new Date("2026-12-18T04:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS).toISOString();

const receipt = (id: string, userId: string, receivedAt: string): ReceiptRecord => ({
  id,
  userId,
  state: "parsed",
  messageId: `<${id}@bank.test>`,
  sender: "alerts@bank.test",
  sizeBytes: 512,
  receivedAt,
  dkimResult: "pass",
  bankTransactionRef: `REF-${id}`,
  mail: { subject: "Debit", body: "Paid 150,000 VND" },
});

const mailOf = (r: ReceiptRecord): RawMail => ({
  receiptId: r.id,
  userId: r.userId,
  messageId: r.messageId,
  sender: r.sender,
  receivedAt: r.receivedAt,
  sizeBytes: r.sizeBytes,
  dkimResult: r.dkimResult,
  subject: "Debit",
  body: "Paid 150,000 VND",
});

async function seed(entries: [string, string, number][]) {
  const store = new MemoryIngestStore();
  for (const [id, userId, age] of entries) {
    const r = receipt(id, userId, daysAgo(age));
    await store.save(r);
    await store.saveRawMail(mailOf(r));
  }
  return store;
}

const deps = (store: MemoryIngestStore, over: Partial<RetentionDeps> = {}): RetentionDeps => ({
  store,
  ...over,
});

describe("bank mail retention", () => {
  it("defaults to 90 days from the registry, not a literal", () => {
    expect(SETTINGS["ingest.mail_retention_days"]).toMatchObject({ default: 90, scope: "user" });
  });

  it("deletes subject and body of a mail older than the default and keeps the receipt", async () => {
    const store = await seed([["old", "u1", 91]]);
    const result = await purgeExpiredMail(deps(store), NOW);
    expect(result).toEqual({ purged: 1, failed: 0 });
    expect(await store.findRawMail("u1", "old")).toBeNull();
    const kept = await store.findById("old");
    expect(kept).toMatchObject({ state: "parsed", bankTransactionRef: "REF-old" });
    expect(kept?.mail).toBeUndefined();
  });

  it("keeps a mail that is not older than the retention", async () => {
    const store = await seed([
      ["fresh", "u1", 89],
      ["edge", "u1", 90],
    ]);
    expect(await purgeExpiredMail(deps(store), NOW)).toEqual({ purged: 0, failed: 0 });
    expect(await store.findRawMail("u1", "fresh")).not.toBeNull();
    expect(await store.findRawMail("u1", "edge")).not.toBeNull();
  });

  it.each([
    { days: 30, age: 31, purged: true },
    { days: 30, age: 29, purged: false },
    { days: 365, age: 200, purged: false },
    { days: 365, age: 366, purged: true },
  ])("uses the user's own value $days at age $age", async ({ days, age, purged }) => {
    const store = await seed([["m", "u1", age]]);
    await purgeExpiredMail(deps(store, { userRetentionDays: async () => days }), NOW);
    expect(await store.findRawMail("u1", "m")).toSatisfy((m) => (m === null) === purged);
  });

  it("applies each user's own value to that user only", async () => {
    const store = await seed([
      ["a", "u1", 40],
      ["b", "u2", 40],
    ]);
    const userRetentionDays = async (userId: string) => (userId === "u1" ? 30 : 365);
    await purgeExpiredMail(deps(store, { userRetentionDays }), NOW);
    expect(await store.findRawMail("u1", "a")).toBeNull();
    expect(await store.findRawMail("u2", "b")).not.toBeNull();
  });

  it("falls back to the service setting, then the registry default", async () => {
    const store = await seed([["m", "u1", 50]]);
    await purgeExpiredMail(
      deps(store, {
        userRetentionDays: async () => undefined,
        settings: { mailRetentionDays: 45 },
      }),
      NOW,
    );
    expect(await store.findRawMail("u1", "m")).toBeNull();
  });

  it("skips a user whose settings cannot be read and goes on with the others", async () => {
    const store = await seed([
      ["a", "u1", 400],
      ["b", "u2", 400],
    ]);
    const userRetentionDays = async (userId: string) => {
      if (userId === "u1") throw new Error("identity down");
      return undefined;
    };
    const errors: unknown[] = [];
    const result = await purgeExpiredMail(deps(store, { userRetentionDays }), NOW, (e) =>
      errors.push(e),
    );
    expect(result).toEqual({ purged: 1, failed: 1 });
    expect(errors).toHaveLength(1);
    expect(await store.findRawMail("u1", "a")).not.toBeNull();
    expect(await store.findRawMail("u2", "b")).toBeNull();
  });
});
