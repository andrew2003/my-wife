import type { CommandSuggestion, Sticker } from "@my-wife/contracts";
import type { ReactNode, Ref, UIEvent } from "react";
import type { ExpressionSettings } from "../lib/expressions";
import {
  ANSWER_CONFIRMED_KEY,
  INBOX_FILTERS,
  STICKERS,
  isOpenQuestion,
  localDay,
  localTime,
  messageExpressionKey,
  optionLabels,
  stickerArtKey,
  type InboxFilter,
  type InboxItem,
} from "../lib/inbox";
import { translate, type Locale } from "../lib/i18n";
import { formatVnd } from "../lib/money-input";
import type { Mode } from "../lib/theme";
import { Mascot } from "./mascot";
import { Skeleton } from "./ui";

export type InboxStatus = "loading" | "ready" | "error";

export interface InboxViewProps {
  locale: Locale;
  status: InboxStatus;
  /** Oldest first. */
  items: InboxItem[];
  filter: InboxFilter;
  now: Date;
  timeZone: string;
  /** Question being answered, so its buttons are disabled. */
  busyId: string | null;
  /** Older messages are being read. */
  loadingOlder: boolean;
  draft: string;
  /** Matches of the draft; the listbox shows while the draft is `/` plus letters. */
  commands: CommandSuggestion[];
  stickersOpen: boolean;
  sending: boolean;
  /** A quick reply failed. */
  replyError: boolean;
  /** A send failed; the draft is kept. */
  sendError: boolean;
  /** Reading the thread again failed; the thread on screen is kept. */
  refreshError?: boolean;
  expressions: ExpressionSettings;
  artAvailable: boolean;
  mode?: Mode;
  /** Scrolling area of the conversation, so the screen can open it at the newest message. */
  threadRef?: Ref<HTMLDivElement>;
  onThreadScroll?: (event: UIEvent<HTMLDivElement>) => void;
  onFilter: (filter: InboxFilter) => void;
  onRetry: () => void;
  onAnswer: (questionId: string, value: string) => void;
  onDraft: (draft: string) => void;
  onPickCommand: (name: string) => void;
  onToggleStickers: () => void;
  onSticker: (sticker: Sticker) => void;
  onSend: () => void;
}

/** The Messages artboard (`Inbox`): heading with filters, one card with the chat and the composer. */
export function InboxView(props: InboxViewProps) {
  const { locale, status, items, filter, timeZone } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const tag = locale === "vi" ? "vi-VN" : "en-US";
  const labels = optionLabels(items);
  const today = localDay(props.now.toISOString(), timeZone);

  // Money and instants in a message are shown as `{amount}` and `{time}` in the user's zone.
  const readable = (raw: Record<string, unknown>): Record<string, string | number> => {
    const out: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "string" || typeof value === "number") out[key] = value;
    }
    if (typeof raw.amountVnd === "number") out.amount = formatVnd(raw.amountVnd);
    if (typeof raw.occurredAt === "string" && !Number.isNaN(Date.parse(raw.occurredAt))) {
      out.time = localTime(raw.occurredAt, timeZone);
    }
    // The reply to a quick reply carries the option value; the thread knows its label.
    if (typeof raw.value === "string" && typeof raw.label !== "string")
      out.label = labels.get(raw.value) ?? raw.value;
    return out;
  };
  const body = (item: InboxItem) => {
    if (item.text && item.sticker === null) {
      // A user entry recorded for a quick reply holds the option value, not words.
      return item.author === "user" ? (labels.get(item.text) ?? item.text) : item.text;
    }
    // The confirmation names the amount when notify sent one, and only the category otherwise.
    const key =
      item.messageKey === ANSWER_CONFIRMED_KEY && typeof item.params.amountVnd !== "number"
        ? `${ANSWER_CONFIRMED_KEY}_plain`
        : item.messageKey;
    const text = translate(locale, key, readable(item.params));
    return text === key ? t("inbox.message_unavailable") : text;
  };

  const kindLabel = (item: InboxItem) => {
    if (item.class === "digest") {
      return t(item.digestKind === "evening" ? "inbox.meta.digest_evening" : "inbox.meta.digest");
    }
    return t(`inbox.meta.${item.class}`);
  };
  const botMeta = (item: InboxItem) => {
    const parts = [localTime(item.createdAt, timeZone), kindLabel(item)];
    if (item.delivery) parts.push(t(`inbox.meta.delivery_${item.delivery}`));
    const q = item.question;
    if (q) {
      if (q.state === "answered") {
        parts.push(t("inbox.meta.answered", { label: item.answer?.label ?? "" }));
      } else if (isOpenQuestion(item)) parts.push(t("inbox.meta.unanswered"));
      else parts.push(t(`inbox.question.${q.state}`));
    }
    return parts.join(" · ");
  };
  const userMeta = (item: InboxItem) =>
    [localTime(item.createdAt, timeZone), t(`inbox.meta.origin_${item.origin ?? "web"}`)].join(
      " · ",
    );

  const dayLabel = (iso: string) =>
    localDay(iso, timeZone) === today
      ? t("inbox.day.today")
      : new Intl.DateTimeFormat(tag, { dateStyle: "medium", timeZone }).format(new Date(iso));

  const art = (key: string, height: number, alt = "") => (
    <span className="inbox-chibi" style={{ height }}>
      <Mascot
        artKey={key}
        size="small"
        alt={alt}
        available={props.artAvailable}
        {...(props.mode ? { mode: props.mode } : {})}
      />
    </span>
  );

  const rows: ReactNode[] = [];
  let lastDay = "";
  for (const item of items) {
    const day = localDay(item.createdAt, timeZone);
    if (day !== lastDay) {
      rows.push(
        <span key={`day-${day}`} className="inbox-day">
          {dayLabel(item.createdAt)}
        </span>,
      );
      lastDay = day;
    }
    if (item.author === "user" && item.sticker) {
      rows.push(
        <div key={item.id} className="inbox-row inbox-sticker-row">
          {art(stickerArtKey(props.expressions, item.sticker), 96)}
          <span className="inbox-meta">{userMeta(item)}</span>
        </div>,
      );
    } else if (item.author === "user") {
      rows.push(
        <div key={item.id} className="inbox-row inbox-mine">
          <div className="inbox-bubble inbox-bubble-mine">{body(item)}</div>
          <span className="inbox-meta">{userMeta(item)}</span>
        </div>,
      );
    } else {
      const open = isOpenQuestion(item);
      const good = item.messageKey === ANSWER_CONFIRMED_KEY;
      rows.push(
        <div key={item.id} className="inbox-row inbox-hers">
          {art(messageExpressionKey(item, props.expressions), 84)}
          <div className="inbox-hers-body">
            <div className={good ? "inbox-bubble inbox-bubble-good" : "inbox-bubble"}>
              {body(item)}
            </div>
            {open && item.question ? (
              <div className="inbox-quick">
                {item.question.options.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    className="inbox-pill"
                    disabled={props.busyId === item.question?.id}
                    onClick={() => props.onAnswer(item.question!.id, o.value)}
                  >
                    {o.label ?? o.labelKey}
                  </button>
                ))}
              </div>
            ) : null}
            <span className="inbox-meta">{botMeta(item)}</span>
          </div>
        </div>,
      );
    }
  }

  const conversation = (() => {
    if (status === "loading") {
      return <Skeleton label={t("inbox.loading")} height="3rem" />;
    }
    if (status === "error") {
      return (
        <div role="alert" className="inbox-note inbox-note-error">
          <span>{t("inbox.error")}</span>
          <button type="button" className="inbox-pill" onClick={props.onRetry}>
            {t("inbox.retry")}
          </button>
        </div>
      );
    }
    return (
      <>
        {props.loadingOlder ? <Skeleton label={t("inbox.loading")} height="3rem" /> : null}
        {rows}
        {items.length === 0 ? <span className="inbox-empty">{t("inbox.empty")}</span> : null}
      </>
    );
  })();

  const showCommands = props.commands.length > 0 && /^\/[^\s]*$/.test(props.draft);
  const filterLabels: Record<InboxFilter, string> = {
    all: t("inbox.filter.all"),
    task: t("inbox.filter.task"),
    money: t("inbox.filter.money"),
    routine: t("inbox.filter.routine"),
    ask: t("inbox.filter.ask"),
  };

  return (
    <main className="inbox">
      <div className="inbox-head">
        <h1 className="inbox-title">{t("inbox.title")}</h1>
        <div role="group" aria-label={t("inbox.filters.label")} className="inbox-filters">
          {INBOX_FILTERS.map((id) => (
            <button
              key={id}
              type="button"
              className="inbox-filter"
              aria-pressed={id === filter}
              onClick={() => props.onFilter(id)}
            >
              {filterLabels[id]}
            </button>
          ))}
        </div>
      </div>
      <section className="inbox-card">
        <div
          role="region"
          tabIndex={0}
          aria-label={t("inbox.conversation.label")}
          className="mw-scroll inbox-chat"
          ref={props.threadRef}
          onScroll={props.onThreadScroll}
        >
          {conversation}
        </div>
        {props.refreshError ? (
          <p role="alert" className="inbox-alert">
            {t("inbox.error.refresh")}{" "}
            <button type="button" className="inbox-pill" onClick={props.onRetry}>
              {t("inbox.retry")}
            </button>
          </p>
        ) : null}
        {props.replyError ? (
          <p role="alert" className="inbox-alert">
            {t("inbox.error.reply")}
          </p>
        ) : null}
        {showCommands ? (
          <div role="listbox" aria-label={t("inbox.commands.label")} className="inbox-commands">
            {props.commands.map((c) => (
              <button
                key={c.name}
                type="button"
                role="option"
                aria-selected="false"
                className="inbox-command"
                onClick={() => props.onPickCommand(c.name)}
              >
                <span className="inbox-command-name">/{c.name}</span>
                <span className="inbox-command-text">{c.description}</span>
              </button>
            ))}
          </div>
        ) : null}
        {props.stickersOpen ? (
          <div role="group" aria-label={t("inbox.stickers.label")} className="inbox-stickers">
            {STICKERS.map((sticker) => (
              <button
                key={sticker}
                type="button"
                aria-label={t(`inbox.sticker.${sticker}`)}
                className="inbox-sticker-button"
                disabled={props.sending}
                onClick={() => props.onSticker(sticker)}
              >
                {art(stickerArtKey(props.expressions, sticker), 60)}
              </button>
            ))}
          </div>
        ) : null}
        {props.sendError ? (
          <p role="alert" className="inbox-alert">
            {t("inbox.error.send")}
          </p>
        ) : null}
        <form
          className="inbox-composer"
          onSubmit={(event) => {
            event.preventDefault();
            props.onSend();
          }}
        >
          <button
            type="button"
            aria-label={t("inbox.sticker.toggle")}
            aria-expanded={props.stickersOpen}
            className="inbox-sticker-toggle"
            onClick={props.onToggleStickers}
          >
            {art(stickerArtKey(props.expressions, "bear_hug"), 38)}
          </button>
          <label className="inbox-input-label">
            <span className="inbox-hidden">{t("inbox.composer.label")}</span>
            <input
              type="text"
              className="inbox-input"
              value={props.draft}
              placeholder={t("inbox.composer.placeholder")}
              onChange={(event) => props.onDraft(event.target.value)}
            />
          </label>
          <button type="submit" className="inbox-send" disabled={props.sending}>
            {t("inbox.composer.send")}
          </button>
        </form>
        <span className="inbox-help">{t("inbox.help")}</span>
      </section>
    </main>
  );
}
