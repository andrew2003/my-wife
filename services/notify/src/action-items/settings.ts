import type { SettingKey } from "@my-wife/contracts";
import type { ActionItemSettings } from "./action-item-service";

/** Transport limit, not a business setting. */
const TIMEOUT_MS = 5_000;
const TODO_DIGEST_KEY: SettingKey = "notify.todo_digest_enabled";

/**
 * Reads the user's to-handle digest switch from identity (`GET /settings` with `x-user-id`).
 * Throws when it cannot be read, so that a digest is never sent against an unknown switch.
 */
export function createActionItemSettingsReader(
  identityUrl: string,
  fetchFn: typeof fetch = fetch,
): (userId: string) => Promise<ActionItemSettings> {
  return async (userId) => {
    const res = await fetchFn(`${identityUrl}/settings`, {
      headers: { "x-user-id": userId },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`identity answered ${res.status}`);
    const body = (await res.json()) as { data?: { values?: Record<string, unknown> } };
    const values = body.data?.values;
    if (!values) throw new Error("identity settings unreadable");
    const enabled = values[TODO_DIGEST_KEY];
    return typeof enabled === "boolean" ? { todoDigestEnabled: enabled } : {};
  };
}
