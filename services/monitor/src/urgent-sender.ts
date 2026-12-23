/** Sends urgent messages to notify over internal HTTP (`POST /internal/messages`). */
import type { MonitorDeps } from "./monitoring";

/** How long notify may take; a later run asks again and notify sends nothing twice. */
const TIMEOUT_MS = 5_000;

export function createUrgentSender(
  notifyUrl: string | (() => string),
  fetchFn: typeof fetch = fetch,
): MonitorDeps["sendUrgent"] {
  return async (message, { userId, channel }) => {
    const base = typeof notifyUrl === "function" ? notifyUrl() : notifyUrl;
    const res = await fetchFn(`${base}/internal/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": userId },
      body: JSON.stringify({ message, channel }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json()) as { ok?: boolean; data?: { delivered?: boolean } };
    if (!body.ok || body.data?.delivered !== true) {
      throw new Error(`urgent message not delivered: ${res.status}`);
    }
  };
}
