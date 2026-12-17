import { createDb } from "@my-wife/service-kit";
import { migrate } from "../migrate";
import { createDrizzleLlmKeyStore } from "./drizzle-key-store";
import type { LlmKeyStore } from "./key-store";

/** The persistent key store of a deployed `ai` service; applies the migrations first. */
export async function openKeyStore(
  databaseUrl: string,
): Promise<{ store: LlmKeyStore; close(): Promise<void> }> {
  const database = createDb(databaseUrl);
  await migrate(database.db);
  return { store: createDrizzleLlmKeyStore(database.db), close: database.close };
}
