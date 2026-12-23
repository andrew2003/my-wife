import {
  ActionItemsResponseSchema,
  ChannelKindSchema,
  DiscordChannelStatusResponseSchema,
  GetSettingsResponseSchema,
  SETTINGS,
  TelegramChannelStatusResponseSchema,
  type ActionItemKind,
  type ActionItemView,
  type ChannelKind,
  type NextDigest,
} from "@my-wife/contracts";
import { localDayAndTime } from "./dashboard";
import { byUrgencyThenNewest, ctaKey, dayMonth, homeLink, titleParams } from "./home";
import { translate, type Locale } from "./i18n";
import type { Loadable } from "./schedule-screen";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface TodoData {
  items: ActionItemView[];
  doneTodayCount: number;
  nextDigest: NextDigest | null;
}

export interface TodoSettings {
  /** `calendar.time_zone`. */
  timeZone: string;
  /** `notify.todo_digest_enabled`. */
  digestEnabled: boolean;
  /** `notify.channel`. */
  channel: ChannelKind;
}

/** The areas of the filter, in the order of the artboard. */
export const TODO_AREAS = ["budget", "schedule", "routines", "settings"] as const;
export type TodoArea = (typeof TODO_AREAS)[number];
export type TodoFilter = "all" | TodoArea;

async function read(doFetch: FetchLike, url: string): Promise<unknown> {
  try {
    const res = await doFetch(url, { cache: "no-store" });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

export async function loadTodo(doFetch: FetchLike = fetch): Promise<Loadable<TodoData>> {
  const parsed = ActionItemsResponseSchema.safeParse(
    await read(doFetch, "/api/notify/action-items"),
  );
  if (!parsed.success || !parsed.data.ok) return { status: "error" };
  return { status: "ready", data: parsed.data.data };
}

export async function loadTodoSettings(doFetch: FetchLike = fetch): Promise<TodoSettings> {
  const parsed = GetSettingsResponseSchema.safeParse(await read(doFetch, "/api/settings"));
  const values = parsed.success && parsed.data.ok ? parsed.data.data.values : {};
  const zone = values["calendar.time_zone"];
  const enabled = values["notify.todo_digest_enabled"];
  const channel = ChannelKindSchema.safeParse(values["notify.channel"]);
  return {
    timeZone: typeof zone === "string" ? zone : SETTINGS["calendar.time_zone"].default,
    digestEnabled:
      typeof enabled === "boolean" ? enabled : SETTINGS["notify.todo_digest_enabled"].default,
    channel: channel.success ? channel.data : SETTINGS["notify.channel"].default,
  };
}

export type LinkedChannels = Record<ChannelKind, boolean>;

/** A status that cannot be read counts as not linked: the routes may not be mounted. */
export async function loadLinkedChannels(doFetch: FetchLike = fetch): Promise<LinkedChannels> {
  const [telegram, discord] = await Promise.all([
    read(doFetch, "/api/notify/channels/telegram"),
    read(doFetch, "/api/notify/channels/discord"),
  ]);
  const t = TelegramChannelStatusResponseSchema.safeParse(telegram);
  const d = DiscordChannelStatusResponseSchema.safeParse(discord);
  return {
    telegram: t.success && t.data.ok && t.data.data.linked,
    discord: d.success && d.data.ok && d.data.data.linked,
  };
}

/** The preferred channel when linked, else the linked one, else the default channel. */
export function channelName(
  linked: LinkedChannels,
  preferred: ChannelKind,
  locale: Locale,
): string {
  const fallback = SETTINGS["notify.channel"].default;
  const other: ChannelKind = preferred === "telegram" ? "discord" : "telegram";
  const kind = linked[preferred] ? preferred : linked[other] ? other : fallback;
  return translate(locale, `onboarding.connect.chat.${kind}.name`);
}

const AREA_PATHS: readonly (readonly [string, TodoArea | "messages"])[] = [
  ["/budget", "budget"],
  ["/anomalies", "budget"],
  ["/penalties", "budget"],
  ["/faults", "budget"],
  ["/debts", "budget"],
  ["/schedule", "schedule"],
  ["/routines", "routines"],
  ["/settings", "settings"],
  ["/inbox", "messages"],
];

/**
 * Area of a link, matched by whole path segments; "messages" shows only under All. A budget item
 * whose link names no area of its own (a receipt, its question) is still under Budget.
 */
export function todoArea(
  link: string,
  ownerService?: ActionItemView["ownerService"],
): TodoArea | "messages" | null {
  const path = link.split(/[?#]/)[0] ?? "";
  const found = AREA_PATHS.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
  const area = found ? found[1] : null;
  return ownerService === "budget" && (area === null || area === "messages") ? "budget" : area;
}

export function todoCounts(items: ActionItemView[]): Record<TodoFilter, number> {
  const counts = { all: items.length, budget: 0, schedule: 0, routines: 0, settings: 0 };
  for (const item of items) {
    const area = todoArea(item.link, item.ownerService);
    if (area && area !== "messages") counts[area] += 1;
  }
  return counts;
}

/** Kinds the artboard draws a detail line for. */
const DETAILED: ReadonlySet<ActionItemKind> = new Set<ActionItemKind>([
  "transaction_unassigned",
  "penalty_due",
  "task_late",
  "commitment_unsigned",
  "calendar_not_connected",
  "setup_incomplete",
]);

function rowTitle(title: ActionItemView["title"], locale: Locale): string {
  const params = titleParams(title.params);
  for (const key of [`todo.title.${title.key}`, title.key]) {
    const text = translate(locale, key, params);
    if (text !== key) return text;
  }
  return translate(locale, "inbox.message_unavailable");
}

function rowDetail(item: ActionItemView, locale: Locale): string | null {
  if (!DETAILED.has(item.kind)) return null;
  const text = translate(locale, `todo.detail.${item.kind}`, titleParams(item.title.params));
  // A sentence with an unfilled parameter is not shown.
  return /\{\w+\}/.test(text) ? null : text;
}

export interface BotChip {
  tone: "next" | "messaged";
  text: string;
}

/** What the bot did or will do about an item; notify decides both facts. */
export function botChip(
  item: ActionItemView,
  now: Date,
  zone: string,
  locale: Locale,
): BotChip | null {
  if (item.inNextDigest) return { tone: "next", text: translate(locale, "todo.chip.next") };
  if (!item.messagedAt) return null;
  const sent = localDayAndTime(new Date(item.messagedAt), zone);
  const time =
    sent.day === localDayAndTime(now, zone).day ? sent.time : `${sent.time} ${dayMonth(sent.day)}`;
  return { tone: "messaged", text: translate(locale, "todo.chip.messaged", { time }) };
}

export interface TodoRow {
  id: string;
  kind: ActionItemKind;
  area: TodoArea | "messages" | null;
  since: string;
  title: string;
  detail: string | null;
  chip: BotChip | null;
  cta: string;
  link: string;
}

/** Urgent rows first, then the newest opened. */
export function todoRows(
  items: ActionItemView[],
  now: Date,
  zone: string,
  locale: Locale,
): TodoRow[] {
  const today = localDayAndTime(now, zone).day;
  return [...items].sort(byUrgencyThenNewest).map((item) => {
    const opened = localDayAndTime(new Date(item.openedAt), zone);
    return {
      // Unique: a producer reports each of its items by kind and reference.
      id: `${item.ownerService}:${item.kind}:${item.ref}`,
      kind: item.kind,
      area: todoArea(item.link, item.ownerService),
      since:
        opened.day === today
          ? translate(locale, "todo.today", { time: opened.time })
          : dayMonth(opened.day),
      title: rowTitle(item.title, locale),
      detail: rowDetail(item, locale),
      chip: botChip(item, now, zone, locale),
      cta: translate(locale, ctaKey(item.kind)),
      link: homeLink(item.link),
    };
  });
}
