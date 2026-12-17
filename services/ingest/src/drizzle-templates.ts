/**
 * PostgreSQL store of learned receipt templates (spec 11, sections 3 and 4). Every statement
 * runs as `ingest_app` scoped to one user.
 */
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { scoped } from "./drizzle-forwarding";
import type { LearnedTemplate, TemplateStore } from "./learning";
import { receiptTemplate } from "./schema";

export function createDrizzleTemplateStore(db: NodePgDatabase): TemplateStore {
  const within = scoped(db);
  return {
    find: (userId, senderKey, fingerprint) =>
      within("app.user_id", userId, async (tx) => {
        const [row] = await tx
          .select()
          .from(receiptTemplate)
          .where(
            and(
              eq(receiptTemplate.userId, userId),
              eq(receiptTemplate.senderKey, senderKey),
              eq(receiptTemplate.fingerprint, fingerprint),
            ),
          );
        return row ? (row as LearnedTemplate) : null;
      }),
    async save(template) {
      await within("app.user_id", template.userId, async (tx) => {
        await tx
          .insert(receiptTemplate)
          .values(template)
          .onConflictDoUpdate({
            target: [
              receiptTemplate.userId,
              receiptTemplate.senderKey,
              receiptTemplate.fingerprint,
            ],
            set: template,
          });
      });
    },
  };
}
