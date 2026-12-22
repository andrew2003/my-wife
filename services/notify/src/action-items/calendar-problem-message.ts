import type { ActionItem, Locale, OutboundMessage } from "@my-wife/contracts";

/** Brand names, not translatable. */
const BRANDS: Record<string, string> = { google: "Google", apple: "Apple" };

/**
 * The one message in Messages about a calendar that newly fails or still differs after repair:
 * the item of `sync` carries the same text. Null for every other item.
 */
export function calendarProblemMessage(
  userId: string,
  item: ActionItem,
  locale: Locale,
  now: Date,
): OutboundMessage | null {
  if (item.ownerService !== "sync" || item.kind !== "channel_unhealthy") return null;
  if (!item.ref.startsWith("calendar:")) return null;
  const provider = item.ref.slice("calendar:".length);
  return {
    id: `calendar-problem-${userId}-${provider}-${now.toISOString()}`,
    class: "timed",
    message: {
      key: item.title.key,
      params: { ...item.title.params, provider: BRANDS[provider] ?? provider },
    },
    locale,
    sourceService: "sync",
    isWakeUp: false,
    actionItem: { kind: item.kind, ref: item.ref },
    createdAt: now.toISOString(),
  };
}
