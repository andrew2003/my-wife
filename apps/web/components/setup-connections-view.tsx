import type { ChannelKind } from "@my-wife/contracts";
import type { ReactNode, RefObject } from "react";
import { translate, type Locale } from "../lib/i18n";
import {
  CHECKS,
  CODE_LENGTH,
  isRequired,
  progressCounts,
  rowAction,
  type CalendarKind,
  type CheckId,
  type ConnectState,
  type FieldId,
  type ZoneChoice,
} from "../lib/onboarding-connect";

export interface SetupConnectionsViewProps {
  locale: Locale;
  state: ConnectState;
  done: Record<CheckId, boolean>;
  videoRef: RefObject<HTMLVideoElement | null>;
  onChannel: (channel: ChannelKind) => void;
  onZoneChoice: (choice: ZoneChoice) => void;
  onCalendarKind: (kind: CalendarKind) => void;
  onField: (field: FieldId, value: string) => void;
  /** The check button of a row. */
  onRun: (id: CheckId) => void;
  onConfirm: () => void;
  onCopy: (value: string) => void;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Fixed links of the artboard. */
const BOT_SITES: Record<ChannelKind, string> = {
  telegram: "https://t.me/BotFather",
  discord: "https://discord.com/developers/applications",
};
const ROW_KEYS: Record<CheckId, string> = {
  chat: "chat",
  key: "key",
  timeZone: "tz",
  calendar: "cal",
  permission: "perm",
};
const ZONE_LIST_ID = "setup-time-zones";
const busy = (on: boolean | undefined) => ({ disabled: !!on, "aria-busy": on || undefined });

interface Field {
  id: FieldId;
  label: string;
  placeholder: string;
  type?: "password";
  list?: string;
}

/** The content of one form box, in the order of the artboard. */
interface Form {
  help: string;
  /** A second paragraph in a soft box under the help text. */
  note?: string;
  infos?: ReactNode;
  options?: {
    label: string;
    items: { id: string; label: string; pressed: boolean; pick: () => void }[];
  };
  fields: Field[];
  action: string;
  wait: string;
  result: string;
}

function Info(props: { label: string; value: string; children: ReactNode }) {
  return (
    <div className="setup-connect-info">
      <span className="setup-connect-info-label">{props.label}</span>
      <span className="setup-connect-info-value">{props.value}</span>
      {props.children}
    </div>
  );
}

function chatForm(props: SetupConnectionsViewProps, t: Translate): Form {
  const { channel } = props.state;
  const telegram = channel === "telegram";
  const field = (id: FieldId, name: string, type?: "password"): Field => ({
    id,
    label: t(`chat.${channel}.${name}Label`),
    placeholder: t(`chat.${channel}.${name}Placeholder`),
    ...(type ? { type } : {}),
  });
  return {
    help: t(`chat.${channel}.help`),
    note: t("chat.dnd"),
    infos: (
      <Info label={t("chat.where")} value={t(`chat.${channel}.where`)}>
        <a
          className="setup-connect-link"
          href={BOT_SITES[channel]}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t(`chat.${channel}.open`)}
        </a>
      </Info>
    ),
    options: {
      label: t("chat.options"),
      items: (["telegram", "discord"] as const).map((id) => ({
        id,
        label: t(`chat.${id}.name`),
        pressed: id === channel,
        pick: () => props.onChannel(id),
      })),
    },
    fields: telegram
      ? [field("telegramToken", "token", "password"), field("telegramUsername", "username")]
      : [
          field("discordToken", "token", "password"),
          field("discordAppId", "appId"),
          field("discordPublicKey", "publicKey"),
        ],
    action: t("chat.action"),
    wait: t(`chat.${channel}.wait`),
    result: t("chat.result"),
  };
}

function keyForm({ state }: SetupConnectionsViewProps, t: Translate): Form {
  return {
    help: t("key.help"),
    fields: [
      { id: "apiKey", label: t("key.label"), placeholder: t("key.placeholder"), type: "password" },
    ],
    action: t("key.action"),
    wait: t("key.wait"),
    result: state.keyResult
      ? t("key.result", {
          provider: t(`key.provider.${state.keyResult.provider}`),
          count: state.keyResult.count,
        })
      : "",
  };
}

function zoneForm(props: SetupConnectionsViewProps, t: Translate): Form {
  const { zoneChoice } = props.state;
  return {
    help: t("tz.help"),
    options: {
      label: t("tz.options"),
      items: (["vn", "other"] as const).map((id) => ({
        id,
        label: t(`tz.${id}`),
        pressed: id === zoneChoice,
        pick: () => props.onZoneChoice(id),
      })),
    },
    fields:
      zoneChoice === "other"
        ? [
            {
              id: "zoneName",
              label: t("tz.name"),
              placeholder: t("tz.placeholder"),
              list: ZONE_LIST_ID,
            },
          ]
        : [],
    action: t("tz.action"),
    wait: t("tz.wait"),
    result: t("tz.result"),
  };
}

function calendarForm(props: SetupConnectionsViewProps, t: Translate): Form {
  const kind = props.state.calendarKind;
  return {
    help: t(`cal.${kind}Help`),
    options: {
      label: t("cal.options"),
      items: (["google", "apple"] as const).map((id) => ({
        id,
        label: t(`cal.${id}`),
        pressed: id === kind,
        pick: () => props.onCalendarKind(id),
      })),
    },
    fields:
      kind === "apple"
        ? [
            { id: "appleId", label: t("cal.appleId"), placeholder: t("cal.appleIdPlaceholder") },
            {
              id: "applePassword",
              label: t("cal.password"),
              placeholder: t("cal.passwordPlaceholder"),
              type: "password",
            },
          ]
        : [],
    action: t("cal.action"),
    wait: t("cal.wait"),
    result: t("cal.result"),
  };
}

const FORMS = { chat: chatForm, key: keyForm, timeZone: zoneForm, calendar: calendarForm } as const;

function Input({ field, props }: { field: Field; props: SetupConnectionsViewProps }) {
  return (
    <label>
      {field.label}
      <input
        type={field.type ?? "text"}
        name={field.id}
        list={field.list}
        placeholder={field.placeholder}
        autoComplete="off"
        value={props.state.fields[field.id]}
        onChange={(e) => props.onField(field.id, e.target.value)}
      />
    </label>
  );
}

/** Waiting for the six-digit code the bot sends. */
function Stage2({ props, t }: { props: SetupConnectionsViewProps; t: Translate }) {
  const { state } = props;
  const channel = state.stage2!.channel;
  const url = state.stage2!.interactionsUrl;
  const complete = state.fields.code.length === CODE_LENGTH;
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
          value={state.fields.code}
          onChange={(e) => props.onField("code", e.target.value)}
        />
      </label>
      {complete ? (
        <button
          type="button"
          className="setup-connect-primary"
          onClick={props.onConfirm}
          {...busy(state.pending.chat)}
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

function Alert({ props, id }: { props: SetupConnectionsViewProps; id: CheckId }) {
  const key = props.state.alerts[id];
  return key ? (
    <p className="setup-alert setup-connect-alert" role="alert">
      {translate(props.locale, key)}
    </p>
  ) : null;
}

function FormBox({
  id,
  props,
  t,
}: {
  id: Exclude<CheckId, "permission">;
  props: SetupConnectionsViewProps;
  t: Translate;
}) {
  const form = FORMS[id](props, t);
  const action = rowAction(id, props.state, props.done);
  return (
    <div className="setup-connect-form">
      <span className="setup-connect-help">{form.help}</span>
      {form.note ? <p className="setup-connect-note">{form.note}</p> : null}
      {form.infos}
      {/* The empty containers keep the spacing of the artboard. */}
      <div
        className="setup-connect-options"
        {...(form.options ? { role: "group", "aria-label": form.options.label } : {})}
      >
        {form.options?.items.map((option) => (
          <button
            key={option.id}
            type="button"
            className="setup-connect-option"
            aria-pressed={option.pressed}
            onClick={option.pick}
          >
            {option.label}
          </button>
        ))}
      </div>
      <div className="setup-connect-grid">
        {form.fields.map((field) => (
          <Input key={field.id} field={field} props={props} />
        ))}
      </div>
      <div className="setup-connect-actions">
        {action === "ready" ? (
          <button
            type="button"
            className="setup-connect-primary"
            onClick={() => props.onRun(id)}
            {...busy(props.state.pending[id])}
          >
            {form.action}
          </button>
        ) : null}
        {action === "wait" ? (
          <>
            <button type="button" className="setup-connect-waiting" disabled aria-disabled="true">
              {form.action}
            </button>
            <span className="setup-connect-wait">{form.wait}</span>
          </>
        ) : null}
        {action === "stage2" ? <Stage2 props={props} t={t} /> : null}
        {action === "result" ? (
          <span role="status" className="setup-connect-result">
            {form.result}
          </span>
        ) : null}
        {action === "checked" ? (
          <button type="button" className="setup-connect-plain" disabled>
            {t("checked")}
          </button>
        ) : null}
      </div>
      <Alert props={props} id={id} />
    </div>
  );
}

/** Step 3 of the canvas (`Onboarding`): five rows, each with a real check. */
export function SetupConnectionsView(props: SetupConnectionsViewProps) {
  const { locale, done, state } = props;
  const t: Translate = (key, params) => translate(locale, `onboarding.connect.${key}`, params);
  return (
    <div className="setup-step setup-connect">
      <h2>{t("title")}</h2>
      <span className="setup-muted">{t("progress", progressCounts(done))}</span>
      {CHECKS.map((id) => (
        <div key={id} className="setup-connect-row" data-done={done[id] || undefined}>
          <span className="setup-connect-ring" aria-hidden="true">
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="3.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M5 12.5l4.5 4.5L19 7.5" />
            </svg>
          </span>
          <span className="setup-connect-text">
            <span className="setup-connect-heading">
              <span className="setup-connect-title">{t(`${ROW_KEYS[id]}.title`)}</span>
              <span className={`setup-tag${isRequired(id) ? " setup-tag-required" : ""}`}>
                {translate(
                  locale,
                  isRequired(id) ? "onboarding.tag.required" : "onboarding.tag.optional",
                )}
              </span>
            </span>
            <span className="setup-connect-help">{t(`${ROW_KEYS[id]}.note`)}</span>
          </span>
          {id === "permission" ? (
            <>
              <button
                type="button"
                className="setup-connect-plain"
                onClick={() => props.onRun(id)}
                {...busy(state.pending.permission)}
              >
                {done.permission ? t("checked") : t("perm.action")}
              </button>
              <video
                ref={props.videoRef}
                className="setup-connect-preview"
                aria-label={t("perm.preview")}
                muted
                playsInline
                hidden={!state.preview}
              />
              <Alert props={props} id={id} />
            </>
          ) : (
            <FormBox id={id} props={props} t={t} />
          )}
        </div>
      ))}
      <datalist id={ZONE_LIST_ID}>
        {Intl.supportedValuesOf("timeZone").map((zone) => (
          <option key={zone} value={zone} />
        ))}
      </datalist>
    </div>
  );
}
