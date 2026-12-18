/**
 * PostgreSQL store of `notify.question`; state changes are single compare-and-set updates. Every
 * statement runs as the non-bypassing `notify_app` role. Writes are scoped to the owner
 * (`app.user_id`); reads without a user (the expiry sweep, lookup by id) run under `app.job`.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { jsonb, text, timestamp } from "drizzle-orm/pg-core";
import type { Question, QuestionState } from "@my-wife/contracts";
import { serviceSchema } from "@my-wife/service-kit";
import type { QuestionStore, StoredQuestion } from "./question-service";

const questionTable = serviceSchema("notify").table("question", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  sourceService: text("source_service").notNull(),
  kind: text("kind").notNull(),
  options: jsonb("options").$type<Question["options"]>().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  state: text("state").notNull(),
  subjectRef: text("subject_ref"),
});

const fromRow = (row: typeof questionTable.$inferSelect): StoredQuestion => ({
  userId: row.userId,
  question: {
    id: row.id,
    sourceService: row.sourceService as Question["sourceService"],
    kind: row.kind as Question["kind"],
    options: row.options,
    expiresAt: row.expiresAt.toISOString(),
    state: row.state as QuestionState,
  },
  ...(row.subjectRef === null ? {} : { subjectRef: row.subjectRef }),
});

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

export function createDrizzleQuestionStore(db: NodePgDatabase): QuestionStore {
  const scoped = <T>(setting: string, value: string, fn: (tx: Tx) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE notify_app"));
      await tx.execute(sql`SELECT set_config(${setting}, ${value}, true)`);
      return fn(tx);
    });
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
    scoped("app.user_id", userId, fn);
  const asSweep = <T>(fn: (tx: Tx) => Promise<T>) => scoped("app.job", "sweep", fn);

  return {
    async create({ userId, question, subjectRef }) {
      const rows = await asUser(userId, (tx) =>
        tx
          .insert(questionTable)
          .values({
            id: question.id,
            userId,
            sourceService: question.sourceService,
            kind: question.kind,
            options: question.options,
            expiresAt: new Date(question.expiresAt),
            state: question.state,
            subjectRef: subjectRef ?? null,
          })
          .onConflictDoNothing()
          .returning({ id: questionTable.id }),
      );
      return rows.length > 0;
    },
    async get(questionId) {
      const [row] = await asSweep((tx) =>
        tx.select().from(questionTable).where(eq(questionTable.id, questionId)),
      );
      return row && fromRow(row);
    },
    async transition(questionId, from, to) {
      const [owner] = await asSweep((tx) =>
        tx
          .select({ userId: questionTable.userId })
          .from(questionTable)
          .where(eq(questionTable.id, questionId)),
      );
      if (!owner) return false;
      const rows = await asUser(owner.userId, (tx) =>
        tx
          .update(questionTable)
          .set({ state: to })
          .where(and(eq(questionTable.id, questionId), inArray(questionTable.state, from)))
          .returning({ id: questionTable.id }),
      );
      return rows.length > 0;
    },
    async listByState(states) {
      const rows = await asSweep((tx) =>
        tx.select().from(questionTable).where(inArray(questionTable.state, states)),
      );
      return rows.map(fromRow);
    },
  };
}
