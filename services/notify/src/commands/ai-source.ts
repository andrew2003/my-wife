import { ListCommandDefinitionsResponseSchema, type CommandDefinition } from "@my-wife/contracts";

/**
 * Reads a user's command registry from the ai service (internal REST). The registry lives in ai;
 * notify only filters it for the autocomplete. When ai does not answer, the list is empty.
 */
export function createAiCommandSource(
  aiUrl: () => string,
  fetcher: typeof fetch = fetch,
): (userId: string) => Promise<CommandDefinition[]> {
  return async (userId) => {
    try {
      const res = await fetcher(`${aiUrl()}/commands/definitions`, {
        headers: { "x-user-id": userId },
      });
      if (!res.ok) return [];
      const parsed = ListCommandDefinitionsResponseSchema.safeParse(await res.json());
      return parsed.success ? parsed.data.data.commands : [];
    } catch {
      return [];
    }
  };
}
