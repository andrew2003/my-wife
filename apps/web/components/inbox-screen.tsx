"use client";

import type { CommandSuggestion, Sticker } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState, type UIEvent } from "react";
import { loadTimeZone } from "../lib/budget-overview";
import {
  defaultExpressionSettings,
  loadExpressions,
  type ExpressionSettings,
} from "../lib/expressions";
import type { Locale } from "../lib/i18n";
import {
  answerInboxQuestion,
  chronological,
  isCommandDraft,
  loadCommandSuggestions,
  loadInboxPage,
  sendChatMessage,
  type InboxFilter,
  type InboxItem,
} from "../lib/inbox";
import type { Mode } from "../lib/theme";
import { InboxView, type InboxStatus } from "./inbox-view";

/** Distance from the top, in pixels, at which older messages are read. */
const OLDER_THRESHOLD = 48;

/**
 * Loads the thread (newest page first, older pages on scroll), answers quick replies and sends
 * messages, commands and stickers. After any write the thread is read again, so what shows is
 * what the service stored.
 */
export function InboxScreen({
  locale,
  artAvailable,
  mode,
}: {
  locale: Locale;
  artAvailable: boolean;
  mode?: Mode;
}) {
  const [status, setStatus] = useState<InboxStatus>("loading");
  const [items, setItems] = useState<InboxItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [timeZone, setTimeZone] = useState("UTC");
  const [now, setNow] = useState(() => new Date(0));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [replyError, setReplyError] = useState(false);
  const [sendError, setSendError] = useState(false);
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState("");
  const [commands, setCommands] = useState<CommandSuggestion[]>([]);
  const [stickersOpen, setStickersOpen] = useState(false);
  const [expressions, setExpressions] = useState<ExpressionSettings>(defaultExpressionSettings);

  const threadRef = useRef<HTMLDivElement>(null);
  // What to do with the scroll position once the next list is drawn.
  const scrollPlan = useRef<{ kind: "bottom" } | { kind: "keep"; height: number } | null>(null);
  const loadToken = useRef(0);
  const suggestToken = useRef(0);

  const load = useCallback(async (next: InboxFilter, quiet: boolean) => {
    const token = ++loadToken.current;
    if (!quiet) setStatus("loading");
    const [page, zone] = await Promise.all([loadInboxPage(next), loadTimeZone()]);
    // A newer read (another filter) wins.
    if (token !== loadToken.current) return;
    setTimeZone(zone);
    setNow(new Date());
    if (page.status === "ready") {
      scrollPlan.current = { kind: "bottom" };
      setItems(page.items);
      setNextCursor(page.nextCursor);
    }
    setStatus(page.status);
  }, []);

  useEffect(() => {
    // A failed read keeps the default set, so stickers still show.
    void loadExpressions().then((res) => {
      if (res.status === "ready") setExpressions(res.settings);
    });
  }, []);
  useEffect(() => {
    void load(filter, false);
  }, [load, filter]);

  // Open at the newest message, and keep the reader's place when older messages arrive above.
  useEffect(() => {
    const plan = scrollPlan.current;
    const el = threadRef.current;
    if (!plan || !el) return;
    scrollPlan.current = null;
    el.scrollTop = plan.kind === "bottom" ? el.scrollHeight : el.scrollHeight - plan.height;
  }, [items, status]);

  useEffect(() => {
    const token = ++suggestToken.current;
    if (!isCommandDraft(draft)) {
      setCommands([]);
      return;
    }
    void loadCommandSuggestions(draft, locale).then((res) => {
      if (token === suggestToken.current) setCommands(res.status === "ready" ? res.items : []);
    });
  }, [draft, locale]);

  const loadOlder = async () => {
    if (!nextCursor || loadingOlder || status !== "ready") return;
    setLoadingOlder(true);
    const page = await loadInboxPage(filter, nextCursor);
    if (page.status === "ready") {
      scrollPlan.current = { kind: "keep", height: threadRef.current?.scrollHeight ?? 0 };
      setItems((prev) => {
        const known = new Set(prev.map((i) => i.id));
        return [...prev, ...page.items.filter((i) => !known.has(i.id))];
      });
      setNextCursor(page.nextCursor);
    }
    setLoadingOlder(false);
  };

  const onThreadScroll = (event: UIEvent<HTMLDivElement>) => {
    if (event.currentTarget.scrollTop <= OLDER_THRESHOLD) void loadOlder();
  };

  const answer = async (questionId: string, value: string) => {
    setBusyId(questionId);
    setReplyError(false);
    const res = await answerInboxQuestion(questionId, value);
    setBusyId(null);
    if (res.status === "error") {
      setReplyError(true);
      return;
    }
    // Accepted or answered elsewhere: the thread now holds the answer and the confirmation.
    await load(filter, true);
  };

  const send = async (message: { text: string } | { sticker: Sticker }) => {
    setSending(true);
    setSendError(false);
    const res = await sendChatMessage(message);
    setSending(false);
    if (!res.ok) {
      // The draft stays so nothing the user wrote is lost.
      setSendError(true);
      return;
    }
    if ("text" in message) setDraft("");
    setStickersOpen(false);
    await load(filter, true);
  };

  const onSend = () => {
    const text = draft.trim();
    if (text === "" || sending) return;
    void send({ text });
  };

  return (
    <InboxView
      locale={locale}
      status={status}
      items={chronological(items)}
      filter={filter}
      now={now}
      timeZone={timeZone}
      busyId={busyId}
      loadingOlder={loadingOlder}
      draft={draft}
      commands={commands}
      stickersOpen={stickersOpen}
      sending={sending}
      replyError={replyError}
      sendError={sendError}
      expressions={expressions}
      artAvailable={artAvailable}
      {...(mode ? { mode } : {})}
      threadRef={threadRef}
      onThreadScroll={onThreadScroll}
      onFilter={setFilter}
      onRetry={() => void load(filter, false)}
      onAnswer={(id, value) => void answer(id, value)}
      onDraft={(next) => {
        setDraft(next);
        setSendError(false);
      }}
      onPickCommand={(name) => setDraft(`/${name} `)}
      onToggleStickers={() => setStickersOpen((open) => !open)}
      onSticker={(sticker) => void send({ sticker })}
      onSend={onSend}
    />
  );
}
