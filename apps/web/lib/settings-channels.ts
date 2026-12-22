/** The chat channel, bank mail and calendar cards of Settings. Each card loads on its own. */
import {
  BankAccountListResponseSchema,
  BankMailSettingListResponseSchema,
  CalendarStatusResponseSchema,
  DiscordChannelStatusResponseSchema,
  ForwardingAddressResponseSchema,
  SendTestMessageResponseSchema,
  TelegramChannelStatusResponseSchema,
  type ChannelKind,
} from "@my-wife/contracts";
import { fieldsOf, mailState } from "./budget-sheet-accounts";
import {
  call,
  CHANNEL_FIELDS,
  CODE_LENGTH,
  codeDigits,
  confirmBotCode,
  connectBot,
  dataOf,
  errorCode,
  type BotFields,
  type ConnectFields,
  type FieldId,
} from "./onboarding-connect";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type Status = "loading" | "ready" | "error";

export interface ChannelBlock {
  channel: ChannelKind;
  status: Status;
  connected: boolean;
  linked: boolean;
  /** The stored bot username or application id; empty when none. */
  stored: string;
  fields: Partial<ConnectFields>;
  /** A test message failed in this visit. */
  failed: boolean;
  alertKey: string | null;
  busy: boolean;
  /** The bot was accepted and waits for its six-digit code. */
  stage2: { interactionsUrl: string | null } | null;
  code: string;
}

export interface MailCard {
  status: Status;
  address: string;
  read: number;
  total: number;
}

export interface CalendarCard {
  status: Status;
  google: boolean;
  apple: boolean;
}

export interface ChannelsState {
  telegram: ChannelBlock;
  discord: ChannelBlock;
  mail: MailCard;
  calendar: CalendarCard;
}
export type CardId = keyof ChannelsState;

/** The one field of each channel that the status returns. */
const STORED_FIELD = { telegram: "telegramUsername", discord: "discordAppId" } as const;

/** A value equal to the stored one is no edit; tokens and the public key are never returned. */
function isEdited(block: Pick<ChannelBlock, "channel" | "stored" | "fields">): boolean {
  return CHANNEL_FIELDS[block.channel].some((id) => {
    const value = (block.fields[id] ?? "").trim();
    if (id !== STORED_FIELD[block.channel]) return value !== "";
    return value.replace(/^@/, "") !== block.stored;
  });
}

const allFilled = (block: Pick<ChannelBlock, "channel" | "fields">) =>
  CHANNEL_FIELDS[block.channel].every((id) => (block.fields[id] ?? "").trim() !== "");

export type Chip = "linked" | "entered" | "unset";

export function chipOf(
  block: Pick<ChannelBlock, "channel" | "connected" | "linked" | "stored" | "fields" | "failed">,
): Chip {
  if (block.failed) return "entered";
  if (block.linked && !isEdited(block)) return "linked";
  return block.connected || allFilled(block) ? "entered" : "unset";
}

const emptyBlock = (channel: ChannelKind): ChannelBlock => ({
  channel,
  status: "loading",
  connected: false,
  linked: false,
  stored: "",
  fields: {},
  failed: false,
  alertKey: null,
  busy: false,
  stage2: null,
  code: "",
});

const NO_BOT_FIELDS: BotFields = {
  telegramToken: "",
  telegramUsername: "",
  discordToken: "",
  discordAppId: "",
  discordPublicKey: "",
};

async function readStatus(channel: ChannelKind, doFetch: FetchLike) {
  const reply = await call(doFetch, "GET", `/api/notify/channels/${channel}`);
  if (channel === "telegram") {
    const data = dataOf(TelegramChannelStatusResponseSchema, reply);
    return data && { ...data, stored: data.botUsername ?? "" };
  }
  const data = dataOf(DiscordChannelStatusResponseSchema, reply);
  return data && { ...data, stored: data.applicationId ?? "" };
}

async function readChannel(channel: ChannelKind, doFetch: FetchLike) {
  const found = await readStatus(channel, doFetch);
  if (!found) return null;
  const { connected, linked, stored } = found;
  const shown = channel === "telegram" && stored ? `@${stored}` : stored;
  const fields: Partial<ConnectFields> = { [STORED_FIELD[channel]]: shown };
  // A Telegram bot that waits for its code reopens the box; Discord returns its address only once.
  const waiting = channel === "telegram" && connected && !linked;
  const stage2 = waiting ? { interactionsUrl: null } : null;
  return {
    connected,
    linked,
    stored,
    fields,
    ...(channel === "telegram" || linked ? { stage2 } : {}),
  };
}

async function readMail(doFetch: FetchLike) {
  const [addressReply, accountsReply, settingsReply] = await Promise.all([
    call(doFetch, "GET", "/api/ingest/forwarding/address"),
    call(doFetch, "GET", "/api/budget/accounts"),
    call(doFetch, "GET", "/api/ingest/bank-mail-settings"),
  ]);
  const address = dataOf(ForwardingAddressResponseSchema, addressReply);
  const accounts = dataOf(BankAccountListResponseSchema, accountsReply);
  const mail = dataOf(BankMailSettingListResponseSchema, settingsReply);
  if (!address || !accounts || !mail) return null;
  const read = accounts.accounts.filter(
    (account) =>
      mailState(
        fieldsOf(account),
        mail.settings.find((s) => s.bankAccountId === account.id),
        account.emailNotificationsConfirmed,
      ).kind === "read",
  ).length;
  return { address: address.address, read, total: accounts.accounts.length };
}

async function readCalendar(doFetch: FetchLike) {
  const reply = await call(doFetch, "GET", "/api/sync/calendar/status");
  const data = dataOf(CalendarStatusResponseSchema, reply);
  return data && { google: data.google.connected, apple: data.apple.connected };
}

export function createChannelsStore(
  onChange: (state: ChannelsState) => void,
  doFetch: FetchLike = fetch,
) {
  let state: ChannelsState = {
    telegram: emptyBlock("telegram"),
    discord: emptyBlock("discord"),
    mail: { status: "loading", address: "", read: 0, total: 0 },
    calendar: { status: "loading", google: false, apple: false },
  };
  const set = <K extends CardId>(card: K, patch: Partial<ChannelsState[K]>) => {
    state = { ...state, [card]: { ...state[card], ...patch } };
    onChange(state);
  };

  const loadCard = async (card: CardId): Promise<void> => {
    set(card, { status: "loading" });
    const found =
      card === "mail"
        ? await readMail(doFetch)
        : card === "calendar"
          ? await readCalendar(doFetch)
          : await readChannel(card, doFetch);
    set(card, found ? { ...found, status: "ready" } : { status: "error" });
  };

  /** Connecting drops the earlier link until the code is confirmed (ADR 0068). */
  const connect = async (channel: ChannelKind): Promise<void> => {
    const fields: BotFields = { ...NO_BOT_FIELDS, ...state[channel].fields };
    set(channel, { busy: true, alertKey: null });
    const result = await connectBot(channel, fields, doFetch);
    if (!result.ok) {
      // A lost answer may still have dropped the old link; the typed values stay.
      const found = await readChannel(channel, doFetch);
      const { fields: _stored, ...status } = found ?? { fields: {} };
      return set(channel, { ...status, busy: false, alertKey: result.errorKey });
    }
    // The secrets leave the state; only what the status would return stays on screen.
    const stored = fields[STORED_FIELD[channel]].trim().replace(/^@/, "");
    set(channel, {
      busy: false,
      connected: true,
      linked: false,
      failed: false,
      stored,
      fields: { [STORED_FIELD[channel]]: channel === "telegram" ? `@${stored}` : stored },
      stage2: { interactionsUrl: result.interactionsUrl },
      code: "",
    });
  };

  return {
    state: () => state,
    loadCard,
    load: async () => {
      const cards = ["telegram", "discord", "mail", "calendar"] as const;
      await Promise.all(cards.map(loadCard));
    },
    type: (channel: ChannelKind, field: FieldId, value: string) =>
      set(channel, { fields: { ...state[channel].fields, [field]: value }, alertKey: null }),
    send: async (channel: ChannelKind): Promise<void> => {
      const block = state[channel];
      if (block.busy) return;
      if (!block.linked || isEdited(block)) {
        if (allFilled(block)) return connect(channel);
        return set(channel, { alertKey: `onboarding.connect.chat.${channel}.wait` });
      }
      set(channel, { busy: true, alertKey: null });
      const reply = await call(doFetch, "POST", `/api/notify/channels/${channel}/test`);
      if (dataOf(SendTestMessageResponseSchema, reply)) {
        return set(channel, { busy: false, failed: false });
      }
      if (errorCode(reply) === "notify.not_linked") {
        const found = await readChannel(channel, doFetch);
        return set(channel, { ...(found ?? { status: "error" }), busy: false });
      }
      set(channel, { busy: false, failed: true, alertKey: "settings.channels.not_delivered" });
    },
    code: (channel: ChannelKind, value: string) =>
      set(channel, { code: codeDigits(value), alertKey: null }),
    confirm: async (channel: ChannelKind): Promise<void> => {
      const { busy, stage2, code } = state[channel];
      if (busy || !stage2 || code.length !== CODE_LENGTH) return;
      set(channel, { busy: true, alertKey: null });
      const result = await confirmBotCode(channel, code, doFetch);
      if (!result.ok) return set(channel, { busy: false, alertKey: result.errorKey });
      set(channel, { busy: false, linked: true, failed: false, stage2: null, code: "" });
    },
  };
}
