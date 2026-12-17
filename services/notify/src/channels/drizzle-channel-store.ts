/**
 * PostgreSQL stores of the `notify` schema (SQL in `drizzle/`). Every statement runs as the
 * non-bypassing `notify_app` role with the one value it may see (spec 40 section 5).
 */
import { and, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { integer, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import type { ChannelKind } from "@my-wife/contracts";
import { serviceSchema } from "@my-wife/service-kit";
import type { ChannelLinkStore } from "./channel-service";
import type { DiscordBotStore } from "./discord-bots";
import {
  ATTEMPT_WINDOW_MS,
  NO_PENDING_CODE,
  type PendingCode,
  type PendingCodeStore,
} from "./link-code";
import type { BotStore } from "./telegram-bots";

const notify = serviceSchema("notify");

const botColumns = () => ({
  userId: text("user_id").primaryKey(),
  sealedToken: text("sealed_token").notNull(),
  secretIndex: text("secret_index").notNull(),
  codeHash: text("code_hash"),
  codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }),
  codeChatId: text("code_chat_id"),
  codeAttempts: integer("code_attempts").notNull(),
  windowStartedAt: timestamp("window_started_at", { withTimezone: true }),
  windowAttempts: integer("window_attempts").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});

const telegramBot = notify.table("telegram_bot", {
  ...botColumns(),
  username: text("username").notNull(),
});
const discordBot = notify.table("discord_bot", {
  ...botColumns(),
  applicationId: text("application_id").notNull(),
  publicKey: text("public_key").notNull(),
});
const channelLink = notify.table(
  "channel_link",
  {
    userId: text("user_id").notNull(),
    channel: text("channel").$type<ChannelKind>().notNull(),
    externalId: text("external_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.channel] })],
);

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];
type Scope = "app.user_id" | "app.secret_index" | "app.external_id";

const date = (value: string | null) => (value ? new Date(value) : null);
const toRow = <T extends PendingCode & { createdAt: string }>(record: T) => ({
  ...record,
  codeExpiresAt: date(record.codeExpiresAt),
  createdAt: new Date(record.createdAt),
});
const fromRow = <T extends { codeExpiresAt: Date | null; createdAt: Date }>(row: T) => ({
  ...row,
  codeExpiresAt: row.codeExpiresAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
});

export function createDrizzleChannelStores(db: NodePgDatabase): {
  telegram: BotStore;
  discord: DiscordBotStore;
  links: ChannelLinkStore;
} {
  const scoped = <T>(scope: Scope, value: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE notify_app"));
      await tx.execute(sql`SELECT set_config(${scope}, ${value}, true)`);
      return fn(tx);
    });
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
    scoped("app.user_id", userId, fn);

  /** The pending-code operations, the same on both bot tables. */
  const codes = (table: typeof telegramBot | typeof discordBot): PendingCodeStore => {
    // Only the four code columns: callers may pass a whole record.
    const set = (pending: PendingCode) => ({
      codeHash: pending.codeHash,
      codeExpiresAt: date(pending.codeExpiresAt),
      codeChatId: pending.codeChatId,
      codeAttempts: pending.codeAttempts,
    });
    return {
      async setCode(userId, pending) {
        await asUser(userId, (tx) =>
          tx.update(table).set(set(pending)).where(eq(table.userId, userId)),
        );
      },
      async countAttempt(userId, now) {
        const since = new Date(now.getTime() - ATTEMPT_WINDOW_MS).toISOString();
        // Every expression reads the row as it was before this update.
        const open = sql`${table.windowStartedAt} > ${since}`;
        const [row] = await asUser(userId, (tx) =>
          tx
            .update(table)
            .set({
              codeAttempts: sql`${table.codeAttempts} + 1`,
              windowAttempts: sql`CASE WHEN ${open} THEN ${table.windowAttempts} + 1 ELSE 1 END`,
              windowStartedAt: sql`CASE WHEN ${open} THEN ${table.windowStartedAt} ELSE ${now.toISOString()}::timestamptz END`,
            })
            .where(eq(table.userId, userId))
            .returning({
              codeAttempts: table.codeAttempts,
              windowAttempts: table.windowAttempts,
            }),
        );
        return row ?? { codeAttempts: 0, windowAttempts: 0 };
      },
      async claimCode(userId, codeHash) {
        const rows = await asUser(userId, (tx) =>
          tx
            .update(table)
            .set(set(NO_PENDING_CODE))
            .where(and(eq(table.userId, userId), eq(table.codeHash, codeHash)))
            .returning({ userId: table.userId }),
        );
        return rows.length > 0;
      },
    };
  };

  return {
    telegram: {
      ...codes(telegramBot),
      async save(record) {
        const row = toRow(record);
        await asUser(record.userId, (tx) =>
          tx
            .insert(telegramBot)
            .values(row)
            .onConflictDoUpdate({ target: telegramBot.userId, set: row }),
        );
      },
      async findByUser(userId) {
        const [row] = await asUser(userId, (tx) =>
          tx.select().from(telegramBot).where(eq(telegramBot.userId, userId)),
        );
        return row && fromRow(row);
      },
      async findBySecretIndex(index) {
        const [row] = await scoped("app.secret_index", index, (tx) =>
          tx.select().from(telegramBot).where(eq(telegramBot.secretIndex, index)),
        );
        return row && fromRow(row);
      },
    },
    discord: {
      ...codes(discordBot),
      async save(record) {
        const row = toRow(record);
        await asUser(record.userId, (tx) =>
          tx
            .insert(discordBot)
            .values(row)
            .onConflictDoUpdate({ target: discordBot.userId, set: row }),
        );
      },
      async findByUser(userId) {
        const [row] = await asUser(userId, (tx) =>
          tx.select().from(discordBot).where(eq(discordBot.userId, userId)),
        );
        return row && fromRow(row);
      },
      async findBySecretIndex(index) {
        const [row] = await scoped("app.secret_index", index, (tx) =>
          tx.select().from(discordBot).where(eq(discordBot.secretIndex, index)),
        );
        return row && fromRow(row);
      },
    },
    links: {
      async findByUser(userId, channel) {
        const [row] = await asUser(userId, (tx) =>
          tx
            .select()
            .from(channelLink)
            .where(and(eq(channelLink.userId, userId), eq(channelLink.channel, channel))),
        );
        return row;
      },
      async findByExternalId(channel, externalId) {
        const [row] = await scoped("app.external_id", externalId, (tx) =>
          tx
            .select()
            .from(channelLink)
            .where(and(eq(channelLink.channel, channel), eq(channelLink.externalId, externalId))),
        );
        return row;
      },
      async add(link) {
        await asUser(link.userId, (tx) =>
          tx
            .insert(channelLink)
            .values(link)
            .onConflictDoUpdate({
              target: [channelLink.userId, channelLink.channel],
              set: { externalId: link.externalId },
            }),
        );
      },
      async remove(userId, channel) {
        await asUser(userId, (tx) =>
          tx
            .delete(channelLink)
            .where(and(eq(channelLink.userId, userId), eq(channelLink.channel, channel))),
        );
      },
    },
  };
}
