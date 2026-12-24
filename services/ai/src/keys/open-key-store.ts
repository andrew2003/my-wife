import type { AppConfig } from "@my-wife/config";
import { createDb } from "@my-wife/service-kit";
import { migrate } from "../migrate";
import { createDrizzleConversationStore } from "../conversation/drizzle-conversation-store";
import type { ConversationStore } from "../conversation";
import { createDrizzleAuditLog } from "../tools/drizzle-audit-log";
import type { AuditLog } from "../tools";
import { createDrizzleLlmKeyStore } from "./drizzle-key-store";
import { createDrizzleMemoryStore, type MemoryStore } from "../memory";
import type { LlmKeyStore } from "./key-store";
import { keyringFrom } from "./secrets-crypto";

type SecretsConfig = Pick<AppConfig, "secretsMasterKey" | "secretsKeyId" | "secretsPreviousKeys">;

/**
 * The persistent stores of a deployed `ai` service; applies the migrations first. Chat text is
 * only ever stored sealed, so without a master key there is no conversation store.
 */
export async function openKeyStore(
  databaseUrl: string,
  secrets?: SecretsConfig,
): Promise<{
  store: LlmKeyStore;
  memories: MemoryStore;
  conversations: ConversationStore | undefined;
  audit: AuditLog;
  close(): Promise<void>;
}> {
  const ring = secrets ? keyringFrom(secrets) : null;
  const database = createDb(databaseUrl);
  await migrate(database.db);
  return {
    store: createDrizzleLlmKeyStore(database.db),
    memories: createDrizzleMemoryStore(database.db),
    conversations: ring ? createDrizzleConversationStore(database.db, ring) : undefined,
    audit: createDrizzleAuditLog(database.db, ring),
    close: database.close,
  };
}
