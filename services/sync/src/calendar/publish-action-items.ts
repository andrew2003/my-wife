import type { ActionItemReport } from "@my-wife/contracts";

/** Sends the complete set of `sync` action items of one user to `notify`. */
export function createActionItemPublisher(
  notifyUrl: string | (() => string),
  send: typeof fetch = fetch,
): (userId: string, items: ActionItemReport[]) => Promise<void> {
  return async (userId, items) => {
    const base = typeof notifyUrl === "function" ? notifyUrl() : notifyUrl;
    const res = await send(`${base}/action-items`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-user-id": userId },
      body: JSON.stringify({ ownerService: "sync", items }),
    });
    if (!res.ok) throw new Error(`notify rejected the action items: ${res.status}`);
  };
}
