/**
 * PostgreSQL store of forwarding addresses, pending Gmail confirmations and bank-mail settings.
 * Every statement
 * runs as the non-bypassing `ingest_app` role scoped to one user (spec 40 section 5); the one
 * lookup without a user, from an address token, may read only the row of that token.
 */
import { and, eq, gte, ne, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { boolean, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { createDb, serviceSchema } from "@my-wife/service-kit";
import type { BankMailSetting, BankMailStore } from "./bank-mail";
import type { ForwardingStore } from "./forwarding";
import type { ForwardingAddressStore } from "./forwarding-address";
import { migrate } from "./migrate";

const schema = serviceSchema("ingest");

const address = schema.table("forwarding_address", {
  userId: text("user_id").primaryKey(),
  token: text("token").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});

const confirmation = schema.table("forwarding_confirmation", {
  userId: text("user_id").primaryKey(),
  code: text("code").notNull(),
  link: text("link"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

const bankMailSetting = schema.table(
  "bank_mail_setting",
  {
    userId: text("user_id").notNull(),
    bankAccountId: text("bank_account_id").notNull(),
    bankBin: text("bank_bin").notNull(),
    senderKey: text("sender_key").notNull(),
    senderAddress: text("sender_address").notNull(),
    bankAccountHint: text("bank_account_hint").notNull(),
    expectMail: boolean("expect_mail").notNull(),
    testState: text("test_state").notNull(),
    testStartedAt: timestamp("test_started_at", { withTimezone: true }),
    testHint: text("test_hint"),
    testReadAt: timestamp("test_read_at", { withTimezone: true }),
    testReadMemo: text("test_read_memo"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.bankAccountId] })],
);

const toSetting = (row: typeof bankMailSetting.$inferSelect): BankMailSetting => {
  const { testState, testStartedAt, testHint, testReadAt, testReadMemo, ...rest } = row;
  return {
    ...rest,
    testState: testState as BankMailSetting["testState"],
    ...(testStartedAt ? { testStartedAt: testStartedAt.toISOString() } : {}),
    ...(testHint ? { testHint: testHint as BankMailSetting["testHint"] } : {}),
    ...(testReadAt ? { testReadAt: testReadAt.toISOString() } : {}),
    ...(testReadMemo ? { testReadMemo } : {}),
  };
};

export type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

export function scoped(db: NodePgDatabase) {
  return <T>(setting: string, value: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE ingest_app"));
      await tx.execute(sql`SELECT set_config(${setting}, ${value}, true)`);
      return fn(tx);
    });
}

export function createDrizzleForwardingStores(db: NodePgDatabase): {
  addresses: ForwardingAddressStore;
  forwarding: ForwardingStore;
  bankMail: BankMailStore;
} {
  const within = scoped(db);
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
    within("app.user_id", userId, fn);

  const own = (userId: string, bankAccountId: string) =>
    and(eq(bankMailSetting.userId, userId), eq(bankMailSetting.bankAccountId, bankAccountId));

  /** The row of this check: same start, and still in the expected state. */
  const sameCheck = (setting: BankMailSetting, state: BankMailSetting["testState"]) =>
    and(
      own(setting.userId, setting.bankAccountId),
      eq(bankMailSetting.testState, state),
      eq(bankMailSetting.testStartedAt, new Date(setting.testStartedAt ?? 0)),
    );

  return {
    bankMail: {
      find: (userId, bankAccountId) =>
        asUser(userId, async (tx) => {
          const [row] = await tx.select().from(bankMailSetting).where(own(userId, bankAccountId));
          return row ? toSetting(row) : null;
        }),
      listByUser: (userId) =>
        asUser(userId, async (tx) => {
          const rows = await tx
            .select()
            .from(bankMailSetting)
            .where(eq(bankMailSetting.userId, userId))
            .orderBy(bankMailSetting.bankAccountId);
          return rows.map(toSetting);
        }),
      async save(setting) {
        const values = {
          ...setting,
          testStartedAt: setting.testStartedAt ? new Date(setting.testStartedAt) : null,
          testHint: setting.testHint ?? null,
          testReadAt: setting.testReadAt ? new Date(setting.testReadAt) : null,
          testReadMemo: setting.testReadMemo ?? null,
        };
        await asUser(setting.userId, (tx) =>
          tx
            .insert(bankMailSetting)
            .values(values)
            .onConflictDoUpdate({
              target: [bankMailSetting.userId, bankMailSetting.bankAccountId],
              set: values,
            }),
        );
      },
      claimRead: (setting, readAt, memo) =>
        asUser(setting.userId, async (tx) => {
          const claimed = await tx
            .update(bankMailSetting)
            .set({
              testState: "read",
              testHint: null,
              testReadAt: readAt,
              testReadMemo: memo || null,
            })
            .where(
              and(
                own(setting.userId, setting.bankAccountId),
                ne(bankMailSetting.testState, "read"),
                eq(bankMailSetting.testStartedAt, new Date(setting.testStartedAt ?? 0)),
              ),
            )
            .returning({ id: bankMailSetting.bankAccountId });
          return claimed.length > 0;
        }),
      expireCheck: (setting, hint) =>
        asUser(setting.userId, async (tx) => {
          await tx
            .update(bankMailSetting)
            .set({ testState: "failed", testHint: hint })
            .where(sameCheck(setting, "waiting"));
        }),
      releaseRead: (before) =>
        asUser(before.userId, async (tx) => {
          await tx
            .update(bankMailSetting)
            .set({
              testState: before.testState,
              testHint: before.testHint ?? null,
              testReadAt: null,
              testReadMemo: null,
            })
            .where(sameCheck(before, "read"));
        }),
    },
    addresses: {
      claimToken: (userId, candidate, now) =>
        asUser(userId, async (tx) => {
          await tx
            .insert(address)
            .values({ userId, token: candidate, createdAt: now })
            .onConflictDoNothing({ target: address.userId });
          const [row] = await tx.select().from(address).where(eq(address.userId, userId));
          return row!.token;
        }),
      findUserByToken: (token) =>
        within("app.address_token", token, async (tx) => {
          const [row] = await tx.select().from(address).where(eq(address.token, token));
          return row?.userId ?? null;
        }),
    },
    forwarding: {
      async savePending(userId, pending) {
        const values = {
          userId,
          code: pending.code,
          link: pending.link,
          expiresAt: new Date(pending.expiresAt),
        };
        await asUser(userId, (tx) =>
          tx
            .insert(confirmation)
            .values(values)
            .onConflictDoUpdate({ target: confirmation.userId, set: values }),
        );
      },
      async findPending(userId, now) {
        const [row] = await asUser(userId, (tx) =>
          tx
            .select()
            .from(confirmation)
            .where(and(eq(confirmation.userId, userId), gte(confirmation.expiresAt, now))),
        );
        return row
          ? { code: row.code, link: row.link, expiresAt: row.expiresAt.toISOString() }
          : null;
      },
    },
  };
}

/** The persistent stores of a deployed `ingest` service; applies the migrations first. */
export async function openForwardingStores(databaseUrl: string) {
  const database = createDb(databaseUrl);
  await migrate(database.db);
  return { ...createDrizzleForwardingStores(database.db), close: database.close };
}
