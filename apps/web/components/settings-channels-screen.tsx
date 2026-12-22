"use client";

import { useEffect, useRef, useState } from "react";
import type { Locale } from "../lib/i18n";
import { createChannelsStore, type ChannelsState } from "../lib/settings-channels";
import { SettingsChannelsView } from "./settings-channels-view";

/** Chat channels, bank mail and calendars: every card reads its own routes. */
export function SettingsChannelsScreen({ locale }: { locale: Locale }) {
  const [state, setState] = useState<ChannelsState>(() => createChannelsStore(() => {}).state());
  const store = useRef<ReturnType<typeof createChannelsStore> | null>(null);

  useEffect(() => {
    store.current = createChannelsStore(setState);
    void store.current.load();
  }, []);

  return (
    <SettingsChannelsView
      locale={locale}
      state={state}
      actions={{
        onType: (channel, field, value) => store.current?.type(channel, field, value),
        onSend: (channel) => void store.current?.send(channel),
        onRetry: (card) => void store.current?.loadCard(card),
        onCode: (channel, value) => store.current?.code(channel, value),
        onConfirm: (channel) => void store.current?.confirm(channel),
        // Without clipboard access the address can still be selected by hand.
        onCopy: (value) => void navigator.clipboard?.writeText(value).catch(() => undefined),
      }}
    />
  );
}
