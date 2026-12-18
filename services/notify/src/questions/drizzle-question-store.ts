/** PostgreSQL store of `notify.question`; state changes are single compare-and-set updates. */
import { and, eq, inArray } from "drizzle-orm";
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

export function createDrizzleQuestionStore(db: NodePgDatabase): QuestionStore {
  return {
    async create({ userId, question, subjectRef }) {
      const rows = await db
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
        .returning({ id: questionTable.id });
      return rows.length > 0;
    },
    async get(questionId) {
      const [row] = await db.select().from(questionTable).where(eq(questionTable.id, questionId));
      return row && fromRow(row);
    },
    async transition(questionId, from, to) {
      const rows = await db
        .update(questionTable)
        .set({ state: to })
        .where(and(eq(questionTable.id, questionId), inArray(questionTable.state, from)))
        .returning({ id: questionTable.id });
      return rows.length > 0;
    },
    async listByState(states) {
      const rows = await db
        .select()
        .from(questionTable)
        .where(inArray(questionTable.state, states));
      return rows.map(fromRow);
    },
  };
}
