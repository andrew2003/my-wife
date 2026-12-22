import type { ChannelKind } from "@my-wife/contracts";
import { translate, type Locale } from "../lib/i18n";
import { CHANNEL_FIELDS, type FieldId } from "../lib/onboarding-connect";
import {
  chipOf,
  type CardId,
  type ChannelBlock,
  type ChannelsState,
} from "../lib/settings-channels";
import { BotCodeBox } from "./bot-code-box";
import { CardState } from "./settings-card-state";

export interface ChannelsActions {
  onType: (channel: ChannelKind, field: FieldId, value: string) => void;
  onSend: (channel: ChannelKind) => void;
  onRetry: (card: CardId) => void;
  onCode: (channel: ChannelKind, value: string) => void;
  onConfirm: (channel: ChannelKind) => void;
  onCopy: (value: string) => void;
}

export interface ChannelsViewProps {
  locale: Locale;
  state: ChannelsState;
  actions: ChannelsActions;
}

/** The locale name of each field and whether it is a secret. */
const FIELDS: Partial<Record<FieldId, { name: string; secret?: boolean }>> = {
  telegramToken: { name: "token", secret: true },
  telegramUsername: { name: "username" },
  discordToken: { name: "token", secret: true },
  discordAppId: { name: "appId" },
  discordPublicKey: { name: "publicKey" },
};

function placeholderKey(block: ChannelBlock, name: string, secret: boolean): string {
  if (secret && block.connected) return "settings.channels.token_saved";
  if (name === "publicKey") return "settings.channels.public_key";
  return `onboarding.connect.chat.${block.channel}.${name}Placeholder`;
}

function Channel({
  locale,
  block,
  actions,
}: {
  locale: Locale;
  block: ChannelBlock;
  actions: ChannelsActions;
}) {
  const t = (key: string) => translate(locale, key);
  const { channel } = block;
  const chip = chipOf(block);
  return (
    <div className="settings-channel">
      <div className="settings-contract-head">
        <h3 className="settings-channel-name">{t(`onboarding.connect.chat.${channel}.name`)}</h3>
        {block.status === "ready" ? (
          <span className="settings-chip" data-tone={chip === "linked" ? "ok" : "late"}>
            {t(`settings.channels.${chip}`)}
          </span>
        ) : null}
      </div>
      {block.status !== "ready" ? (
        <CardState locale={locale} status={block.status} onRetry={() => actions.onRetry(channel)} />
      ) : (
        <>
          <div className="settings-channel-fields">
            {CHANNEL_FIELDS[channel].map((id) => {
              const field = FIELDS[id];
              if (!field) return null;
              return (
                <label key={id} className="settings-field">
                  {t(`onboarding.connect.chat.${channel}.${field.name}Label`)}
                  <input
                    type={field.secret ? "password" : "text"}
                    className="settings-input"
                    value={block.fields[id] ?? ""}
                    placeholder={t(placeholderKey(block, field.name, field.secret === true))}
                    autoComplete="off"
                    onChange={(e) => actions.onType(channel, id, e.target.value)}
                  />
                </label>
              );
            })}
          </div>
          {block.stage2 ? (
            <BotCodeBox
              locale={locale}
              channel={channel}
              interactionsUrl={block.stage2.interactionsUrl}
              code={block.code}
              busy={block.busy}
              onCode={(value) => actions.onCode(channel, value)}
              onConfirm={() => actions.onConfirm(channel)}
              onCopy={actions.onCopy}
            />
          ) : null}
          {block.alertKey ? (
            <p role="alert" className="settings-alert">
              {t(block.alertKey)}
            </p>
          ) : null}
          <button
            type="button"
            className="settings-cancel settings-start"
            disabled={block.busy}
            aria-busy={block.busy}
            onClick={() => actions.onSend(channel)}
          >
            {t("settings.channels.test")}
          </button>
        </>
      )}
    </div>
  );
}

/** Chat channels, bank mail and calendars; the last two only read. */
export function SettingsChannelsView({ locale, state, actions }: ChannelsViewProps) {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const { mail, calendar } = state;
  const calendarLine = (["google", "apple"] as const)
    .map((id) =>
      t(`settings.calendars.${calendar[id] ? "connected" : "not_connected"}`, {
        provider: t(`settings.calendars.${id}`),
      }),
    )
    .join(" · ");
  return (
    <>
      <section className="settings-card settings-card-even" aria-labelledby="settings-chat-title">
        <h2 id="settings-chat-title" className="settings-card-title">
          {t("settings.channels.title")}
        </h2>
        <Channel locale={locale} block={state.telegram} actions={actions} />
        <Channel locale={locale} block={state.discord} actions={actions} />
      </section>
      <section className="settings-card settings-card-even" aria-labelledby="settings-mail-title">
        <h2 id="settings-mail-title" className="settings-card-title">
          {t("settings.mail.title")}
        </h2>
        {mail.status !== "ready" ? (
          <CardState locale={locale} status={mail.status} onRetry={() => actions.onRetry("mail")} />
        ) : (
          <div className="settings-contract-row">
            <span className="settings-contract-text">
              <span className="settings-key-label">{t("settings.mail.address")}</span>
              <span className="settings-mail-address">{mail.address}</span>
              <span className="settings-mail-read">
                {t("settings.mail.read", { read: mail.read, total: mail.total })}
              </span>
            </span>
            <a className="settings-contract-link" href="/budget/sheet?tab=accounts">
              {t("settings.mail.edit")}
            </a>
          </div>
        )}
      </section>
      <section className="settings-card settings-card-even" aria-labelledby="settings-cal-title">
        <h2 id="settings-cal-title" className="settings-card-title">
          {t("settings.calendars.title")}
        </h2>
        {calendar.status !== "ready" ? (
          <CardState
            locale={locale}
            status={calendar.status}
            onRetry={() => actions.onRetry("calendar")}
          />
        ) : (
          <div className="settings-contract-row">
            <span className="settings-contract-text settings-contract-value">{calendarLine}</span>
            <a className="settings-contract-link" href="/schedule/calendar">
              {t("settings.calendars.open")}
            </a>
          </div>
        )}
      </section>
    </>
  );
}
