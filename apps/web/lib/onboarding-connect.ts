import {
  AppleConnectResponseSchema,
  CalendarSetupReturnQuerySchema,
  CalendarStatusResponseSchema,
  ConfirmChannelResponseSchema,
  ConnectDiscordBotResponseSchema,
  ConnectTelegramBotResponseSchema,
  ConsentGrantResponseSchema,
  DiscordChannelStatusResponseSchema,
  GetSettingsResponseSchema,
  PushPublicKeyResponseSchema,
  PushSubscriptionRequestSchema,
  PushSubscriptionResponseSchema,
  SaveKeyResponseSchema,
  SETTINGS,
  StartLinkResponseSchema,
  TelegramChannelStatusResponseSchema,
  UpdateSettingResponseSchema,
  type ChannelKind,
  type ConsentKind,
} from "@my-wife/contracts";
import type { z } from "zod";
import { digitsOnly } from "./money-input";
import type { OnboardingStep, SetupProgress } from "./onboarding";
import { CONSENT_TEXT_VERSION } from "./privacy";

/** First-time setup step 3 (connections with real checks): state rules and gateway calls. */

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The five rows, in the order of the artboard. */
export const CHECKS = ["chat", "key", "timeZone", "calendar", "permission"] as const;
export type CheckId = (typeof CHECKS)[number];

/** The progress item behind each required row; the calendar is optional and has none. */
const CHECK_ITEMS: Partial<Record<CheckId, OnboardingStep>> = {
  chat: "connect_channel",
  key: "llm_key",
  timeZone: "time_zone",
  permission: "notifications_camera_install",
};
export const isRequired = (id: CheckId) => CHECK_ITEMS[id] !== undefined;

export type CalendarKind = "google" | "apple";
export type Connected = Record<CalendarKind, boolean>;
export type ZoneChoice = "vn" | "other";
export interface ChannelState {
  connected: boolean;
  linked: boolean;
}
export type KeyProvider = Extract<
  z.infer<typeof SaveKeyResponseSchema>,
  { ok: true }
>["data"]["key"]["provider"];
export interface KeyResult {
  provider: KeyProvider;
  count: number;
}

export interface ConnectFields {
  telegramToken: string;
  telegramUsername: string;
  discordToken: string;
  discordAppId: string;
  discordPublicKey: string;
  /** The six-digit code from the bot. */
  code: string;
  apiKey: string;
  zoneName: string;
  appleId: string;
  applePassword: string;
}
export type FieldId = keyof ConnectFields;
/** The bot credentials, the only fields `connectBot` reads. */
export type BotFields = Pick<
  ConnectFields,
  "telegramToken" | "telegramUsername" | "discordToken" | "discordAppId" | "discordPublicKey"
>;

export interface ConnectState {
  channel: ChannelKind;
  linked: Record<ChannelKind, boolean>;
  /** Waiting for the six-digit code of this channel. */
  stage2: { channel: ChannelKind; interactionsUrl: string | null } | null;
  keyResult: KeyResult | null;
  /** A bot field was typed in since the credentials were sent or the channel chosen. */
  botEdited: boolean;
  zoneChoice: ZoneChoice;
  /** The zone the user has confirmed, or null. */
  confirmedZone: string | null;
  calendarKind: CalendarKind;
  calendar: Connected;
  fields: ConnectFields;
  /** Locale key of the refusal of each row. */
  alerts: Partial<Record<CheckId, string>>;
  /** Rows with a request running. */
  pending: Partial<Record<CheckId, boolean>>;
  /** The camera preview is showing. */
  preview: boolean;
}

export const VIETNAM_ZONE = "Asia/Ho_Chi_Minh";
/** Browsers still report the older name of the same zone. */
const sameZone = (zone: string) => (zone === "Asia/Saigon" ? VIETNAM_ZONE : zone);
const DEFAULT_ZONE = SETTINGS["calendar.time_zone"].default;

export function timeZonePreselection(
  browserZone: string,
  savedZone: string,
  confirmed: boolean,
): { choice: ZoneChoice; name: string } {
  const saved = sameZone(savedZone);
  const browser = sameZone(browserZone);
  // A saved or confirmed zone is the user's own choice and wins over the browser.
  const zone = saved !== DEFAULT_ZONE || confirmed ? saved : browser;
  return zone === VIETNAM_ZONE ? { choice: "vn", name: "" } : { choice: "other", name: zone };
}

const isDone = (items: SetupProgress["items"], step: OnboardingStep | undefined) =>
  items.some((item) => item.step === step && item.status === "done");

export function rowsDone(
  items: SetupProgress["items"],
  calendar: Connected,
): Record<CheckId, boolean> {
  return {
    chat: isDone(items, CHECK_ITEMS.chat),
    key: isDone(items, CHECK_ITEMS.key),
    timeZone: isDone(items, CHECK_ITEMS.timeZone),
    calendar: calendar.google || calendar.apple,
    permission: isDone(items, CHECK_ITEMS.permission),
  };
}

export function progressCounts(done: Record<CheckId, boolean>) {
  const required = CHECKS.filter(isRequired);
  return {
    done: CHECKS.filter((id) => done[id]).length,
    total: CHECKS.length,
    reqDone: required.filter((id) => done[id]).length,
    reqTotal: required.length,
  };
}

export interface ConnectSnapshot {
  telegram: ChannelState;
  discord: ChannelState;
  calendar: Connected;
  items: SetupProgress["items"];
  /** `calendar.time_zone`. */
  savedZone: string;
  browserZone: string;
}

export function initialConnect(found: ConnectSnapshot): ConnectState {
  const { telegram, discord, calendar } = found;
  const confirmed = isDone(found.items, "time_zone");
  const zone = timeZonePreselection(found.browserZone, found.savedZone, confirmed);
  const channel: ChannelKind = telegram.linked
    ? "telegram"
    : discord.linked
      ? "discord"
      : telegram.connected || !discord.connected
        ? "telegram"
        : "discord";
  return {
    channel,
    linked: { telegram: telegram.linked, discord: discord.linked },
    // Discord returns its address only once, so only Telegram reopens at the code.
    stage2:
      channel === "telegram" && telegram.connected && !telegram.linked
        ? { channel, interactionsUrl: null }
        : null,
    keyResult: null,
    botEdited: false,
    zoneChoice: zone.choice,
    confirmedZone: confirmed ? sameZone(found.savedZone) : null,
    calendarKind: calendar.apple && !calendar.google ? "apple" : "google",
    calendar,
    fields: {
      telegramToken: "",
      telegramUsername: "",
      discordToken: "",
      discordAppId: "",
      discordPublicKey: "",
      code: "",
      apiKey: "",
      zoneName: zone.name,
      appleId: "",
      applePassword: "",
    },
    alerts: {},
    pending: {},
    preview: false,
  };
}

export const CHANNEL_FIELDS: Record<ChannelKind, readonly FieldId[]> = {
  telegram: ["telegramToken", "telegramUsername"],
  discord: ["discordToken", "discordAppId", "discordPublicKey"],
};

export function fieldTyped(state: ConnectState, id: FieldId, value: string): ConnectState {
  const bot = CHANNEL_FIELDS[state.channel].includes(id);
  return {
    ...state,
    botEdited: state.botEdited || bot,
    fields: { ...state.fields, [id]: id === "code" ? codeDigits(value) : value },
  };
}

/** The bot was accepted: the step waits for its code. */
export function botSent(
  state: ConnectState,
  channel: ChannelKind,
  interactionsUrl: string | null,
): ConnectState {
  return {
    ...state,
    // New credentials drop the earlier link until the new code is confirmed.
    linked: { ...state.linked, [channel]: false },
    stage2: { channel, interactionsUrl },
    botEdited: false,
    fields: { ...state.fields, code: "" },
  };
}

/** The code was right: the bot is linked. */
export function botLinked(state: ConnectState, channel: ChannelKind): ConnectState {
  return {
    ...state,
    linked: { ...state.linked, [channel]: true },
    stage2: null,
    botEdited: false,
    fields: { ...state.fields, code: "" },
  };
}

/** The zone "Confirm the time zone" would save; empty while no name is typed. */
export const chosenZone = (state: ConnectState) =>
  state.zoneChoice === "vn" ? VIETNAM_ZONE : state.fields.zoneName.trim();

/** What a form row shows under its fields. */
export type RowAction = "wait" | "ready" | "stage2" | "result" | "checked";

export function rowAction(
  id: Exclude<CheckId, "permission">,
  state: ConnectState,
  done: Record<CheckId, boolean>,
): RowAction {
  const { fields } = state;
  const filled = (keys: readonly FieldId[]) => keys.every((key) => fields[key].trim() !== "");
  const typed = (keys: readonly FieldId[]) => keys.some((key) => fields[key] !== "");
  switch (id) {
    case "chat": {
      const keys = CHANNEL_FIELDS[state.channel];
      const linked = state.linked[state.channel];
      if (state.stage2?.channel === state.channel && !linked) return "stage2";
      // The values stay on screen after linking, as drawn.
      if (linked && !state.botEdited) return "result";
      return filled(keys) ? "ready" : "wait";
    }
    case "key":
      if (filled(["apiKey"])) return "ready";
      if (state.keyResult) return "result";
      return done.key ? "checked" : "wait";
    case "timeZone": {
      const zone = chosenZone(state);
      if (zone === "") return "wait";
      return zone === state.confirmedZone ? "result" : "ready";
    }
    case "calendar": {
      const connected = state.calendar[state.calendarKind];
      if (state.calendarKind === "google") return connected ? "result" : "ready";
      const keys: readonly FieldId[] = ["appleId", "applePassword"];
      if (connected && !typed(keys)) return "result";
      return filled(keys) ? "ready" : "wait";
    }
  }
}

export const CODE_LENGTH = 6;
export const codeDigits = (raw: string) => digitsOnly(raw).slice(0, CODE_LENGTH);

const ALERT_CODES: ReadonlySet<string> = new Set([
  "notify.invalid_bot",
  "notify.invalid_code",
  "notify.code_expired",
  "notify.too_many_attempts",
  "notify.event_unavailable",
  "ai.invalid_request",
  "ai.provider_unknown",
  "ai.key_refused",
  "ai.secrets_unavailable",
  "ai.key_save_failed",
  "identity.invalid_setting",
  "identity.consent_text_outdated",
  "camera.blocked",
  "camera.missing",
  "push.unavailable",
  "calendar.access_denied",
  "calendar.invalid_state",
  "calendar.consent_required",
  "calendar.link_failed",
  "calendar.test_event_failed",
  "calendar.invalid_credentials",
  "calendar.apple_unavailable",
]);

export const SAVE_FAILED_KEY = "onboarding.error.save";

export const connectErrorKey = (code: string) =>
  ALERT_CODES.has(code) ? `onboarding.connect.error.${code}` : SAVE_FAILED_KEY;

/** The query Google sends the browser back with, or null when this is not such a return. */
export function readCalendarReturn(search: string): { errorKey: string | null } | null {
  const query = CalendarSetupReturnQuerySchema.safeParse(
    Object.fromEntries(new URLSearchParams(search)),
  );
  if (!query.success) return null;
  const { result, reason } = query.data;
  return {
    errorKey:
      result === "connected" ? null : connectErrorKey(`calendar.${reason ?? "link_failed"}`),
  };
}

export type Refusal = { ok: false; errorKey: string };
export type Outcome<T = object> = ({ ok: true } & T) | Refusal;
const refusal = (code: string): Refusal => ({ ok: false, errorKey: connectErrorKey(code) });

export interface Reply {
  status: number;
  body: unknown;
}

export async function call(
  doFetch: FetchLike,
  method: "GET" | "POST" | "PUT",
  url: string,
  body?: unknown,
): Promise<Reply> {
  try {
    const res = await doFetch(url, {
      method,
      cache: "no-store",
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch {
    return { status: 0, body: null };
  }
}

/** The data of a successful reply that matches its contract schema, or null. */
export function dataOf<S extends z.ZodType<{ ok: boolean; data?: unknown }>>(
  schema: S,
  reply: Reply,
): Extract<z.infer<S>, { ok: true }>["data"] | null {
  if (reply.status < 200 || reply.status >= 300) return null;
  const parsed = schema.safeParse(reply.body);
  if (!parsed.success) return null;
  const value = parsed.data as { ok: boolean; data?: unknown };
  return value.ok ? (value.data as Extract<z.infer<S>, { ok: true }>["data"]) : null;
}

export const errorCode = (reply: Reply): string =>
  (reply.body as { error?: { code?: string } } | null)?.error?.code ?? "";

export interface Connections {
  telegram: ChannelState;
  discord: ChannelState;
  calendar: Connected;
  /** `calendar.time_zone`, read each time the step is entered. */
  savedZone: string;
}

/** Both channel statuses, the calendar status and the zone, or null when one cannot be read. */
export async function loadConnections(doFetch: FetchLike = fetch): Promise<Connections | null> {
  const [telegramReply, discordReply, calendarReply, settingsReply] = await Promise.all([
    call(doFetch, "GET", "/api/notify/channels/telegram"),
    call(doFetch, "GET", "/api/notify/channels/discord"),
    call(doFetch, "GET", "/api/sync/calendar/status"),
    call(doFetch, "GET", "/api/settings"),
  ]);
  const telegram = dataOf(TelegramChannelStatusResponseSchema, telegramReply);
  const discord = dataOf(DiscordChannelStatusResponseSchema, discordReply);
  const calendar = dataOf(CalendarStatusResponseSchema, calendarReply);
  const settings = dataOf(GetSettingsResponseSchema, settingsReply);
  if (!telegram || !discord || !calendar || !settings) return null;
  const zone = settings.values["calendar.time_zone"];
  return {
    telegram: { connected: telegram.connected, linked: telegram.linked },
    discord: { connected: discord.connected, linked: discord.linked },
    calendar: { google: calendar.google.connected, apple: calendar.apple.connected },
    savedZone: typeof zone === "string" ? zone : DEFAULT_ZONE,
  };
}

/** Sends the bot credentials; Discord answers with the address for its application. */
export async function connectBot(
  channel: ChannelKind,
  fields: BotFields,
  doFetch: FetchLike = fetch,
): Promise<Outcome<{ interactionsUrl: string | null }>> {
  const url = `/api/notify/channels/${channel}`;
  if (channel === "telegram") {
    const reply = await call(doFetch, "POST", url, {
      botToken: fields.telegramToken.trim(),
      botUsername: fields.telegramUsername.trim(),
    });
    return dataOf(ConnectTelegramBotResponseSchema, reply)
      ? { ok: true, interactionsUrl: null }
      : refusal(errorCode(reply));
  }
  const reply = await call(doFetch, "POST", url, {
    botToken: fields.discordToken.trim(),
    applicationId: fields.discordAppId.trim(),
    publicKey: fields.discordPublicKey.trim(),
  });
  const data = dataOf(ConnectDiscordBotResponseSchema, reply);
  return data ? { ok: true, interactionsUrl: data.interactionsUrl } : refusal(errorCode(reply));
}

export async function confirmBotCode(
  channel: ChannelKind,
  code: string,
  doFetch: FetchLike = fetch,
): Promise<Outcome> {
  const reply = await call(doFetch, "POST", `/api/notify/channels/${channel}/confirm`, { code });
  return dataOf(ConfirmChannelResponseSchema, reply) ? { ok: true } : refusal(errorCode(reply));
}

type SavedKey = Extract<z.infer<typeof SaveKeyResponseSchema>, { ok: true }>["data"];

/** Stores a model key; the reply says whether the provider accepted it. */
export async function postKey(
  apiKey: string,
  doFetch: FetchLike = fetch,
): Promise<Outcome<{ data: SavedKey }>> {
  const reply = await call(doFetch, "POST", "/api/keys", { apiKey: apiKey.trim() });
  const data = dataOf(SaveKeyResponseSchema, reply);
  if (data) return { ok: true, data };
  // A body the server will not read is the same refusal as an unreadable key.
  const unreadable = reply.status === 413 || reply.status === 415;
  return refusal(unreadable ? "ai.invalid_request" : errorCode(reply));
}

/** The test call of the model key. */
export async function saveKey(
  apiKey: string,
  doFetch: FetchLike = fetch,
): Promise<Outcome<{ result: KeyResult }>> {
  const posted = await postKey(apiKey, doFetch);
  if (!posted.ok) return posted;
  const { key, models } = posted.data;
  if (!key.valid) return refusal("ai.key_refused");
  return { ok: true, result: { provider: key.provider, count: models?.length ?? 0 } };
}

export async function saveTimeZone(value: string, doFetch: FetchLike = fetch): Promise<Outcome> {
  const reply = await call(doFetch, "PUT", "/api/settings", { key: "calendar.time_zone", value });
  return dataOf(UpdateSettingResponseSchema, reply) ? { ok: true } : refusal(errorCode(reply));
}

async function consent(kind: ConsentKind, doFetch: FetchLike): Promise<Outcome> {
  const reply = await call(doFetch, "POST", "/api/consents", {
    kind,
    textVersion: CONSENT_TEXT_VERSION,
  });
  return dataOf(ConsentGrantResponseSchema, reply) ? { ok: true } : refusal(errorCode(reply));
}

export const grantCameraConsent = (doFetch: FetchLike = fetch) => consent("camera", doFetch);

/**
 * The address of Google's sign-in page for the calendar link. `returnTo` names the screen Google
 * sends the browser back to; without it that is first-time setup.
 */
export async function startGoogle(
  doFetch: FetchLike = fetch,
  returnTo?: "calendar",
): Promise<Outcome<{ url: string }>> {
  const granted = await consent("google_sync", doFetch);
  if (!granted.ok) return granted;
  const reply = await call(doFetch, "POST", "/api/sync/link/start", {
    target: "calendar",
    ...(returnTo ? { returnTo } : {}),
  });
  const data = dataOf(StartLinkResponseSchema, reply);
  if (data) return { ok: true, url: data.authorizationUrl };
  // `sync` answers with bare codes; the connection screen names them, setup keeps its own line.
  return refusal(returnTo ? `calendar.${errorCode(reply)}` : errorCode(reply));
}

export async function connectApple(
  appleId: string,
  appPassword: string,
  doFetch: FetchLike = fetch,
): Promise<Outcome> {
  const granted = await consent("apple_calendar_sync", doFetch);
  if (!granted.ok) return granted;
  const reply = await call(doFetch, "POST", "/api/sync/link/apple", {
    appleId: appleId.trim(),
    appPassword,
  });
  // `sync` answers with bare codes (ADR 0067).
  return dataOf(AppleConnectResponseSchema, reply)
    ? { ok: true }
    : refusal(`calendar.${errorCode(reply)}`);
}

export interface CameraDeps {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  /** Shows the stream and resolves with a frame once there is one. */
  showPreview: (stream: MediaStream) => Promise<unknown>;
  /** May load its model first; a rejection means the frame was not analysed. */
  analyzer: { analyze: (frame: unknown, atMs: number) => unknown };
  now: () => number;
}

const CAMERA_ERRORS: Record<string, string> = {
  NotFoundError: "camera.missing",
  OverconstrainedError: "camera.missing",
  NotAllowedError: "camera.blocked",
  SecurityError: "camera.blocked",
};

/** Opens the camera and analyses one preview frame on this device; nothing is sent. */
export async function checkCamera(deps: CameraDeps): Promise<Outcome> {
  try {
    const stream = await deps.getUserMedia({ video: true });
    await deps.analyzer.analyze(await deps.showPreview(stream), deps.now());
    return { ok: true };
  } catch (error) {
    return refusal(CAMERA_ERRORS[(error as Error).name] ?? "");
  }
}

export interface PushDeps {
  requestPermission: () => Promise<NotificationPermission>;
  /** Registers the service worker and subscribes with the server's public key. */
  subscribe: (publicKey: string) => Promise<unknown>;
}

/** The notification half of "Grant permission". It never holds the camera row back. */
export async function enablePush(deps: PushDeps, doFetch: FetchLike = fetch): Promise<Outcome> {
  const unavailable = refusal("push.unavailable");
  try {
    if ((await deps.requestPermission()) !== "granted") return unavailable;
    const key = dataOf(
      PushPublicKeyResponseSchema,
      await call(doFetch, "GET", "/api/push/public-key"),
    );
    if (!key) return unavailable;
    const subscription = PushSubscriptionRequestSchema.safeParse(
      await deps.subscribe(key.publicKey),
    );
    if (!subscription.success) return unavailable;
    const reply = await call(doFetch, "POST", "/api/push/subscriptions", subscription.data);
    return dataOf(PushSubscriptionResponseSchema, reply) ? { ok: true } : unavailable;
  } catch {
    return unavailable;
  }
}
