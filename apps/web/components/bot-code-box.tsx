import type { ChannelKind } from "@my-wife/contracts";
import type { ReactNode } from "react";
import { translate, type Locale } from "../lib/i18n";
import { CODE_LENGTH } from "../lib/onboarding-connect";

/** The labelled value box of setup step 3. */
export function Info(props: { label: string; value: string; children: ReactNode }) {
  return (
    <div className="setup-connect-info">
      <span className="setup-connect-info-label">{props.label}</span>
      <span className="setup-connect-info-value">{props.value}</span>
      {props.children}
    </div>
  );
}

export interface BotCodeBoxProps {
  locale: Locale;
  channel: ChannelKind;
  /** The address for the Discord application; null for Telegram. */
  interactionsUrl: string | null;
  code: string;
  busy: boolean | undefined;
  onCode: (value: string) => void;
  onConfirm: () => void;
  onCopy: (value: string) => void;
}

/** Waiting for the six-digit code the bot sends: setup step 3 and Settings. */
export function BotCodeBox(props: BotCodeBoxProps) {
  const { channel, interactionsUrl: url } = props;
  const t = (key: string) => translate(props.locale, `onboarding.connect.${key}`);
  return (
    <div role="status" className="setup-connect-stage2">
      <span className="setup-connect-stage2-text">{t(`chat.${channel}.stage2`)}</span>
      {url ? (
        <Info label={t("chat.discord.url")} value={url}>
          <button type="button" className="setup-connect-plain" onClick={() => props.onCopy(url)}>
            {t("copy")}
          </button>
        </Info>
      ) : null}
      <label>
        {t("chat.code")}
        <input
          type="text"
          inputMode="numeric"
          name="code"
          placeholder={t("chat.codePlaceholder")}
          autoComplete="off"
          value={props.code}
          onChange={(e) => props.onCode(e.target.value)}
        />
      </label>
      {props.code.length === CODE_LENGTH ? (
        <button
          type="button"
          className="setup-connect-primary"
          onClick={props.onConfirm}
          disabled={!!props.busy}
          aria-busy={props.busy || undefined}
        >
          {t("chat.confirm")}
        </button>
      ) : (
        <button type="button" className="setup-connect-waiting" disabled aria-disabled="true">
          {t("chat.confirm")}
        </button>
      )}
    </div>
  );
}
