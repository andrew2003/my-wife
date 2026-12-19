import { createDb } from "@my-wife/service-kit";
import { migrate } from "../migrate";
import { createDrizzleLlmKeyStore } from "./drizzle-key-store";
import { createDrizzleMemoryStore, type MemoryStore } from "../memory";
import type { LlmKeyStore } from "./key-store";

/** The persistent stores (keys, memory) of a deployed `ai` service; applies the migrations first. */
export async function openKeyStore(
  databaseUrl: string,
): Promise<{ store: LlmKeyStore; memories: MemoryStore; close(): Promise<void> }> {
  const database = createDb(databaseUrl);
  await migrate(database.db);
  return {
    store: createDrizzleLlmKeyStore(database.db),
    memories: createDrizzleMemoryStore(database.db),
    close: database.close,
  };
}
