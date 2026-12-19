import { RecordThreadEntryRequestSchema } from "@my-wife/contracts";
import { postJson } from "./http";

/** The notify route that stores one message-thread entry (ADR 0117). Internal only. */
export const THREAD_ENTRY_PATH = "/thread/entries";

export interface NotifyClient {
  recordThreadEntry(userId: string, entry: unknown): Promise<void>;
}

export function createNotifyClient(baseUrl: string, fetchFn: typeof fetch = fetch): NotifyClient {
  return {
    async recordThreadEntry(userId, entry) {
      const body = RecordThreadEntryRequestSchema.parse(entry);
      await postJson(fetchFn, "notify", `${baseUrl}${THREAD_ENTRY_PATH}`, userId, body);
    },
  };
}
