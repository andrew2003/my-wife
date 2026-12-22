"use client";

import type { CalendarProvider } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  anyConnected,
  changeContent,
  changeInterval,
  compareAgain,
  connectAppleAndSync,
  connectGoogle,
  disconnectCalendar,
  loadCalendarConnect,
  readScreenReturn,
  readSync,
  syncCalendar,
  toggleContent,
  withDays,
  type CalendarData,
  type ContentKind,
} from "../lib/calendar-connect";
import type { Locale } from "../lib/i18n";
import {
  CalendarConnectView,
  type AlertArea,
  type CalendarConnectViewProps,
} from "./calendar-connect-view";

const SYNC_ERROR = "calendar_connect.error.sync";

/** State of the calendar connection screen: one action at a time, then a fresh read. */
export function CalendarConnectScreen({ locale }: { locale: Locale }) {
  const [status, setStatus] = useState<CalendarConnectViewProps["status"]>("loading");
  const [data, setData] = useState<CalendarData | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [alerts, setAlerts] = useState<CalendarConnectViewProps["alerts"]>({});
  const [justSynced, setJustSynced] = useState<CalendarConnectViewProps["justSynced"]>({});
  const [justCompared, setJustCompared] = useState(false);
  const [appleId, setAppleId] = useState("");
  const [applePassword, setApplePassword] = useState("");
  const running = useRef(false);
  // Read once from the address, which is then cleared so a reload does not sync again.
  const googleReturn = useRef<ReturnType<typeof readScreenReturn>>(null);

  const alert = (area: AlertArea, key: string) => setAlerts((a) => ({ ...a, [area]: key }));

  const reread = async (current: CalendarData) => {
    const sync = await readSync(current.settings, Date.now());
    if (!sync) return setStatus("error");
    setData({ settings: current.settings, ...sync });
  };

  /** Runs one action of a card; a second press while it runs is ignored. */
  const run = async (action: string, area: AlertArea, work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(action);
    setJustCompared(false);
    setAlerts((a) => {
      const next = { ...a };
      delete next[area];
      return next;
    });
    await work();
    running.current = false;
    setBusy(null);
  };

  const load = useCallback(async () => {
    setStatus("loading");
    const found = await loadCalendarConnect(Date.now());
    if (!found) return setStatus("error");
    setData(found);
    setStatus("ready");
    const back = googleReturn.current;
    if (!back) return;
    googleReturn.current = null;
    if (back.errorKey) return alert("google", back.errorKey);
    await run("sync.google", "google", async () => {
      if (!(await syncCalendar("google"))) alert("google", SYNC_ERROR);
      await reread(found);
    });
    // The helpers above only touch state setters and refs.
  }, []);

  useEffect(() => {
    const back = readScreenReturn(window.location.search);
    if (back) {
      googleReturn.current = back;
      window.history.replaceState(null, "", window.location.pathname);
    }
    void load();
  }, [load]);

  const setSynced = (provider: CalendarProvider, on: boolean) =>
    setJustSynced((s) => ({ ...s, [provider]: on }));

  const onInterval = (minutes: number) => {
    if (!data || minutes === data.settings.intervalMinutes) return;
    void run(`interval.${minutes}`, "auto", async () => {
      if (!(await changeInterval(minutes))) return alert("auto", "calendar_connect.error.save");
      await reread({ ...data, settings: { ...data.settings, intervalMinutes: minutes } });
    });
  };

  const onSync = (provider: CalendarProvider) => {
    if (!data) return;
    void run(`sync.${provider}`, provider, async () => {
      const ok = await syncCalendar(provider);
      if (!ok) alert(provider, SYNC_ERROR);
      await reread(data);
      setSynced(provider, ok);
    });
  };

  const onDisconnect = (provider: CalendarProvider) => {
    if (!data) return;
    void run(`disconnect.${provider}`, provider, async () => {
      if (!(await disconnectCalendar(provider))) {
        return alert(provider, "calendar_connect.error.disconnect");
      }
      setSynced(provider, false);
      await reread(data);
    });
  };

  const onConnectGoogle = () => {
    void run("connect.google", "google", async () => {
      const result = await connectGoogle();
      if (!result.ok) return alert("google", result.errorKey);
      window.location.assign(result.url);
      // The button stays busy while the browser leaves for Google.
      await new Promise<never>(() => {});
    });
  };

  const onConnectApple = () => {
    if (!data) return;
    void run("connect.apple", "apple", async () => {
      const result = await connectAppleAndSync(appleId, applePassword);
      if (!result.ok) return alert("apple", result.errorKey);
      setAppleId("");
      setApplePassword("");
      if (!result.synced) alert("apple", SYNC_ERROR);
      await reread(data);
    });
  };

  const onToggle = (kind: ContentKind) => {
    if (!data) return;
    const content = toggleContent(data.settings.content, kind);
    void run(`content.${kind}`, "content", async () => {
      const result = await changeContent(content, anyConnected(data.status));
      if (!result.saved) return alert("content", "calendar_connect.error.save");
      if (!result.synced) alert("content", SYNC_ERROR);
      for (const provider of result.failed) alert(provider, SYNC_ERROR);
      setJustSynced({});
      await reread({ ...data, settings: { ...data.settings, content } });
    });
  };

  const onCompare = () => {
    if (!data) return;
    void run("compare", "table", async () => {
      const result = await compareAgain();
      if (!result.ok) return alert("table", "calendar_connect.error.compare");
      const now = Date.now();
      const sync = await withDays(data.settings, data.status, result.reconciliation, now);
      if (!sync) return setStatus("error");
      setData({ settings: data.settings, ...sync });
      setJustCompared(true);
    });
  };

  return (
    <CalendarConnectView
      locale={locale}
      status={status}
      data={data}
      nowMs={Date.now()}
      busy={busy}
      alerts={alerts}
      justSynced={justSynced}
      justCompared={justCompared}
      appleId={appleId}
      applePassword={applePassword}
      onRetry={() => void load()}
      onInterval={onInterval}
      onSync={onSync}
      onDisconnect={onDisconnect}
      onConnectGoogle={onConnectGoogle}
      onAppleId={setAppleId}
      onApplePassword={setApplePassword}
      onConnectApple={onConnectApple}
      onToggle={onToggle}
      onCompare={onCompare}
    />
  );
}
