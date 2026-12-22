"use client";

import { SETTINGS } from "@my-wife/contracts";
import { useCallback, useEffect, useState } from "react";
import type { Locale } from "../lib/i18n";
import type { Loadable } from "../lib/schedule-screen";
import type { Mode } from "../lib/theme";
import {
  channelName,
  loadLinkedChannels,
  loadTodo,
  loadTodoSettings,
  type LinkedChannels,
  type TodoData,
  type TodoFilter,
  type TodoSettings,
} from "../lib/todo";
import { useArt } from "./art-context";
import { TodoView } from "./todo-view";

const NONE_LINKED: LinkedChannels = { telegram: false, discord: false };

/** Loads the list of open items and reads it again when the page becomes visible. */
export function TodoScreen({ locale, mode }: { locale: Locale; mode?: Mode }) {
  const { available } = useArt();
  const [list, setList] = useState<Loadable<TodoData>>({ status: "loading" });
  const [settings, setSettings] = useState<TodoSettings | null>(null);
  const [linked, setLinked] = useState<LinkedChannels>(NONE_LINKED);
  const [filter, setFilter] = useState<TodoFilter>("all");
  const [nowMs, setNowMs] = useState(0);

  const fetchList = useCallback(async () => {
    const next = await loadTodo();
    setNowMs(Date.now());
    // A failed quiet re-read keeps the list already on screen.
    setList((prev) => (next.status === "error" && prev.status === "ready" ? prev : next));
  }, []);

  useEffect(() => {
    void loadTodoSettings().then(setSettings);
    void loadLinkedChannels().then(setLinked);
    void fetchList();
    // An item handled elsewhere is gone on return.
    const reread = () => {
      if (document.visibilityState === "visible") void fetchList();
    };
    document.addEventListener("visibilitychange", reread);
    window.addEventListener("pageshow", reread);
    return () => {
      document.removeEventListener("visibilitychange", reread);
      window.removeEventListener("pageshow", reread);
    };
  }, [fetchList]);

  return (
    <TodoView
      locale={locale}
      // The times and the digest sentence depend on the settings, so the list waits for them.
      todo={settings ? list : { status: "loading" }}
      channel={channelName(linked, settings?.channel ?? SETTINGS["notify.channel"].default, locale)}
      digestEnabled={settings?.digestEnabled ?? SETTINGS["notify.todo_digest_enabled"].default}
      zone={settings?.timeZone ?? SETTINGS["calendar.time_zone"].default}
      nowMs={nowMs}
      filter={filter}
      artAvailable={available}
      {...(mode ? { mode } : {})}
      onFilter={setFilter}
      onRetry={() => {
        setList({ status: "loading" });
        void fetchList();
      }}
    />
  );
}
