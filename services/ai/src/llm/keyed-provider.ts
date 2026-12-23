import { SETTINGS } from "@my-wife/contracts";
import type { ResolvedKey } from "../keys/key-service";
import { createHttpProvider } from "./http-provider";
import type { LlmProvider } from "./provider";

export interface KeyedProviderOptions {
  /** The user's primary key with the model they selected. */
  resolveKey: (userId: string) => Promise<ResolvedKey | null>;
  readSettings: (userId: string) => Promise<Record<string, unknown>>;
  fetchFn?: typeof fetch;
}

/** Answers each request with the model of the user who made it, on the user's own key. */
export function createKeyedProvider(o: KeyedProviderOptions): LlmProvider {
  return {
    id: "user-key",
    async complete(request) {
      const key = request.userId ? await o.resolveKey(request.userId) : null;
      if (!key) throw Object.assign(new Error("no_key"), { reason: "key_invalid" });
      const def = SETTINGS["ai.request_timeout_seconds"];
      const values = await o.readSettings(request.userId!).catch(() => ({}));
      const seconds = def.schema.safeParse(
        (values as Record<string, unknown>)["ai.request_timeout_seconds"],
      );
      return createHttpProvider(key, o.fetchFn, {
        timeoutMs: (seconds.success ? seconds.data : def.default) * 1000,
      }).complete(request);
    },
  };
}
