import { SETTINGS, UpdateSettingResponseSchema, type TimeRange } from "@my-wife/contracts";
import { translate, type Locale } from "./i18n";
import { enablePush } from "./onboarding-connect";

/** The "Time zone, quiet hours" section of Settings: values, writes and browser push. */

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The ten zones of the artboard, in its order. Their names are locale keys. */
export const ZONES = [
  "Asia/Ho_Chi_Minh",
  "Asia/Bangkok",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Australia/Sydney",
  "Europe/London",
  "Europe/Berlin",
  "America/New_York",
  "America/Los_Angeles",
] as const;

/** "UTC+7", "UTC+5:30" or "UTC−5": the offset of the zone at that moment. */
export function offsetLabel(zone: string, at: Date): string {
  const name =
    new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
      .formatToParts(at)
      .find((part) => part.type === "timeZoneName")?.value ?? "";
  const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(name);
  if (!match) return "UTC+0";
  const [, sign, hours, minutes] = match;
  const rest = minutes === "00" ? "" : `:${minutes}`;
  return `UTC${sign === "-" ? "−" : "+"}${Number(hours)}${rest}`;
}

export function zoneLabel(zone: string, at: Date, locale: Locale): string {
  const listed = (ZONES as readonly string[]).includes(zone);
  const name = listed ? translate(locale, `settings.time.zone.${zone}`) : zone;
  return `${name} · ${offsetLabel(zone, at)}`;
}

/** The ten zones, plus the saved one when it is not among them. */
export function zoneOptions(saved: string, at: Date, locale: Locale) {
  const zones: string[] = [...ZONES];
  if (!zones.includes(saved)) zones.push(saved);
  return zones.map((value) => ({ value, label: zoneLabel(value, at, locale) }));
}

export interface TimeValues {
  zone: string;
  quiet: TimeRange;
  morning: string;
  evening: string;
  digest: boolean;
}

const FIELDS = {
  "calendar.time_zone": "zone",
  "notify.quiet_hours": "quiet",
  "notify.morning_digest_time": "morning",
  "notify.evening_digest_time": "evening",
  "notify.todo_digest_enabled": "digest",
} as const satisfies Record<string, keyof TimeValues>;
type TimeKey = keyof typeof FIELDS;

export type TimeChange = {
  [K in TimeKey]: { key: K; value: TimeValues[(typeof FIELDS)[K]] };
}[TimeKey];

/** Parses each value with the schema of its key; a missing or invalid value takes the default. */
export function parseTimeValues(values: Record<string, unknown>): TimeValues {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(FIELDS)) {
    const definition = SETTINGS[key as TimeKey];
    const parsed = definition.schema.safeParse(values[key]);
    out[field] = parsed.success ? parsed.data : definition.default;
  }
  const result = out as unknown as TimeValues;
  // Browsers and older profiles use the former name of the same zone.
  return result.zone === "Asia/Saigon" ? { ...result, zone: "Asia/Ho_Chi_Minh" } : result;
}

export async function persistTimeChange(
  change: TimeChange,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  try {
    const res = await doFetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(change),
    });
    const parsed = UpdateSettingResponseSchema.safeParse(await res.json());
    return res.ok && parsed.success && parsed.data.ok;
  } catch {
    return false;
  }
}

/** The card a change belongs to; its alert line shows there. */
export type TimeCard = "zone" | "quiet";
const cardOf = (key: TimeKey): TimeCard => (key === "calendar.time_zone" ? "zone" : "quiet");

export interface TimeState {
  values: TimeValues;
  failed: ReadonlySet<TimeCard>;
  /** The zone of the last successful zone write in this visit. */
  changedZone: string | null;
}

/**
 * Shows a change at once and writes changes one after another, so the server sees them in the
 * order the user made them. A failed write puts the saved value back unless a newer change of
 * the same key is waiting.
 */
export function createTimeStore(
  initial: TimeValues,
  persist: (change: TimeChange) => Promise<boolean>,
  onChange: (state: TimeState) => void = () => undefined,
) {
  let saved = initial;
  let state: TimeState = { values: initial, failed: new Set(), changedZone: null };
  let queue: Promise<void> = Promise.resolve();
  const latest = new Map<TimeKey, TimeChange>();
  const retries = new Map<TimeCard, TimeChange>();

  const publish = (next: Partial<TimeState>) => {
    state = { ...state, ...next };
    onChange(state);
  };
  const marked = (card: TimeCard, on: boolean) => {
    const failed = new Set(state.failed);
    if (on) failed.add(card);
    else failed.delete(card);
    return failed;
  };

  const change = (next: TimeChange): Promise<void> => {
    const field = FIELDS[next.key];
    const card = cardOf(next.key);
    latest.set(next.key, next);
    publish({ values: { ...state.values, [field]: next.value }, failed: marked(card, false) });
    queue = queue.then(async () => {
      if (await persist(next)) {
        saved = { ...saved, [field]: next.value };
        if (next.key === "calendar.time_zone") publish({ changedZone: next.value });
        return;
      }
      if (latest.get(next.key) !== next) return;
      retries.set(card, next);
      publish({ values: { ...state.values, [field]: saved[field] }, failed: marked(card, true) });
    });
    return queue;
  };

  return {
    state: () => state,
    change,
    retry: (card: TimeCard): Promise<void> => {
      const last = retries.get(card);
      return last ? change(last) : queue;
    },
  };
}

/** The browser half of the push switch, injected so that tests need no browser. */
export interface PushBrowser {
  permission: () => NotificationPermission;
  requestPermission: () => Promise<NotificationPermission>;
  subscribe: (publicKey: string) => Promise<unknown>;
  getSubscription: () => Promise<{ endpoint: string; unsubscribe: () => Promise<boolean> } | null>;
}

export type PushResult = { ok: true } | { ok: false; errorKey: string };
const PUSH_FAILED: PushResult = { ok: false, errorKey: "settings.save_failed" };

/** On only when this browser allows notifications and holds a subscription. */
export async function readPushState(browser: PushBrowser): Promise<boolean> {
  try {
    if (browser.permission() !== "granted") return false;
    return (await browser.getSubscription()) !== null;
  } catch {
    return false;
  }
}

/** Asks the permission and subscribes, with the same steps as first-time setup. */
export async function turnPushOn(
  browser: PushBrowser,
  doFetch: FetchLike = fetch,
): Promise<PushResult> {
  let refused = false;
  const result = await enablePush(
    {
      requestPermission: async () => {
        const answer = await browser.requestPermission();
        refused = answer !== "granted";
        return answer;
      },
      subscribe: browser.subscribe,
    },
    doFetch,
  );
  if (result.ok) return { ok: true };
  return refused ? { ok: false, errorKey: "settings.time.push_blocked" } : PUSH_FAILED;
}

/** The server forgets the device first; the browser keeps its subscription if that fails. */
export async function turnPushOff(
  browser: PushBrowser,
  doFetch: FetchLike = fetch,
): Promise<PushResult> {
  try {
    const subscription = await browser.getSubscription();
    if (!subscription) return { ok: true };
    const res = await doFetch("/api/push/subscriptions", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    });
    if (!res.ok) return PUSH_FAILED;
    await subscription.unsubscribe();
    return { ok: true };
  } catch {
    return PUSH_FAILED;
  }
}
