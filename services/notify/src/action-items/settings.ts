import { SETTINGS, type SettingKey } from "@my-wife/contracts";
import type { ActionItemSettings } from "./action-item-service";

/** Transport limit, not a business setting. */
const TIMEOUT_MS = 5_000;

const FIELDS: Record<keyof ActionItemSettings, SettingKey> = {
  dueReminderHours: "notify.todo_due_reminder_hours",
  timeZone: "calendar.time_zone",
  morningDigestTime: "notify.morning_digest_time",
  eveningDigestTime: "notify.evening_digest_time",
  todoDigestEnabled: "notify.todo_digest_enabled",
  deliveryRetries: "notify.delivery_retries",
  quietHours: "notify.quiet_hours",
  urgentMinGapMinutes: "monitor.urgent_min_gap_minutes",
};

/**
 * Reads the user's to-handle digest settings from identity (`GET /settings` with `x-user-id`).
 * Throws when they cannot be read, so that a digest is never sent with guessed settings.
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
    const found = Object.entries(FIELDS).flatMap(([field, key]) => {
      const parsed = SETTINGS[key].schema.safeParse(values[key]);
      return parsed.success ? [[field, parsed.data]] : [];
    });
    return Object.fromEntries(found) as ActionItemSettings;
  };
}
