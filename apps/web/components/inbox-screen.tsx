"use client";

import { useEffect, useMemo, useRef, useSyncExternalStore, type UIEvent } from "react";
import {
  defaultExpressionSettings,
  loadExpressions,
  type ExpressionSettings,
} from "../lib/expressions";
import { useState } from "react";
import type { Locale } from "../lib/i18n";
import { chronological } from "../lib/inbox";
import { ThreadStore, defaultThreadDeps } from "../lib/inbox-thread";
import type { Mode } from "../lib/theme";
import { InboxView } from "./inbox-view";

/** Distance from the top, in pixels, at which older messages are read. */
const OLDER_THRESHOLD = 48;

/** Draws the thread kept by `ThreadStore` and keeps its scroll position. */
export function InboxScreen({
  locale,
  artAvailable,
  mode,
}: {
  locale: Locale;
  artAvailable: boolean;
  mode?: Mode;
}) {
  const store = useMemo(() => new ThreadStore(defaultThreadDeps(locale)), [locale]);
  const s = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [expressions, setExpressions] = useState<ExpressionSettings>(defaultExpressionSettings);
  const threadRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // A failed read keeps the default set, so stickers still show.
    void loadExpressions().then((res) => {
      if (res.status === "ready") setExpressions(res.settings);
    });
  }, []);
  useEffect(() => {
    void store.load("all", false);
  }, [store]);

  // Open at the newest message, and keep the reader's place when older messages arrive above.
  useEffect(() => {
    const plan = s.scroll;
    const el = threadRef.current;
    if (!plan || !el) return;
    el.scrollTop = plan.kind === "bottom" ? el.scrollHeight : el.scrollHeight - plan.height;
    store.scrolled();
  }, [s.scroll, s.items, s.status, store]);

  const onThreadScroll = (event: UIEvent<HTMLDivElement>) => {
    if (event.currentTarget.scrollTop <= OLDER_THRESHOLD) {
      void store.loadOlder(event.currentTarget.scrollHeight);
    }
  };

  return (
    <InboxView
      locale={locale}
      status={s.status}
      items={chronological(s.items)}
      filter={s.filter}
      now={s.now}
      timeZone={s.timeZone}
      busyId={s.busyId}
      loadingOlder={s.loadingOlder}
      draft={s.draft}
      commands={s.commands}
      stickersOpen={s.stickersOpen}
      sending={s.sending}
      replyError={s.replyError}
      sendError={s.sendError}
      refreshError={s.refreshError}
      expressions={expressions}
      artAvailable={artAvailable}
      {...(mode ? { mode } : {})}
      threadRef={threadRef}
      onThreadScroll={onThreadScroll}
      onFilter={(filter) => void store.load(filter, false)}
      onRetry={() => void store.load(s.filter, s.status === "ready")}
      onAnswer={(id, value) => void store.answer(id, value)}
      onDraft={(next) => void store.setDraft(next)}
      onPickCommand={(name) => void store.setDraft(`/${name} `)}
      onToggleStickers={() => store.toggleStickers()}
      onSticker={(sticker) => void store.sendSticker(sticker)}
      onSend={() => void store.sendDraft()}
    />
  );
}
