import {
  DiscordChannelStatusResponseSchema,
  ListKeysResponseSchema,
  TelegramChannelStatusResponseSchema,
} from "@my-wife/contracts";
import type { ChecklistChecks } from "./checklist";

/** Transport limit of one internal read, so setup screens never hang on a stuck service. */
const CHECK_TIMEOUT_MS = 3_000;

export type SetupCheckOptions = {
  /** Read per request, so the dev runner can pass URLs of services that start later. */
  notifyUrl: () => string;
  aiUrl: () => string;
  fetch?: typeof fetch;
};

/**
 * The real setup checks identity reads over internal REST (spec 40 section 7). Every check
 * throws when the answer cannot be read, which leaves the item pending.
 */
export function createSetupChecks(
  opts: SetupCheckOptions,
): Required<Pick<ChecklistChecks, "channelLinked" | "llmKeyValid">> {
  async function read(url: string, userId: string): Promise<unknown> {
    const res = await (opts.fetch ?? fetch)(url, {
      headers: { "x-user-id": userId },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`setup check answered ${res.status}`);
    return res.json();
  }

  async function linked(channel: "telegram" | "discord", userId: string): Promise<boolean> {
    const schema =
      channel === "telegram"
        ? TelegramChannelStatusResponseSchema
        : DiscordChannelStatusResponseSchema;
    const body = schema.parse(await read(`${opts.notifyUrl()}/channels/${channel}`, userId));
    if (!body.ok) throw new Error("setup check refused");
    return body.data.linked;
  }

  return {
    async channelLinked(userId) {
      const results = await Promise.allSettled([
        linked("telegram", userId),
        linked("discord", userId),
      ]);
      // One linked channel is enough, whatever happens to the other read.
      if (results.some((r) => r.status === "fulfilled" && r.value)) return true;
      const failed = results.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
      return false;
    },
    async llmKeyValid(userId) {
      // A user has at most one key per role, so the first page holds the primary one.
      const body = ListKeysResponseSchema.parse(await read(`${opts.aiUrl()}/keys`, userId));
      if (!body.ok) throw new Error("setup check refused");
      return body.data.keys.some((k) => k.role === "primary" && k.valid);
    },
  };
}
