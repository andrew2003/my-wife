"use client";

import { GetSettingsResponseSchema } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Locale } from "../lib/i18n";
import { subscribeToPush } from "../lib/push-subscription";
import {
  createTimeStore,
  parseTimeValues,
  persistTimeChange,
  readPushState,
  turnPushOff,
  turnPushOn,
  type PushBrowser,
  type TimeState,
} from "../lib/settings-time";
import { SettingsTimeView, type TimeViewProps } from "./settings-time-view";

const browserPush: PushBrowser = {
  permission: () => Notification.permission,
  requestPermission: () => Notification.requestPermission(),
  subscribe: subscribeToPush,
  getSubscription: async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    return (await registration?.pushManager.getSubscription()) ?? null;
  },
};

/**
 * The time zone and quiet hours section: loads the values, then writes every change at once.
 * The push switch reflects this browser's own subscription.
 */
export function SettingsTimeScreen({ locale }: { locale: Locale }) {
  const [status, setStatus] = useState<TimeViewProps["status"]>("loading");
  const [state, setState] = useState<TimeState>({
    values: parseTimeValues({}),
    failed: new Set(),
    changedZone: null,
  });
  const [push, setPush] = useState<TimeViewProps["push"]>({
    on: false,
    busy: false,
    errorKey: null,
  });
  const [browserZone, setBrowserZone] = useState("");
  const store = useRef<ReturnType<typeof createTimeStore> | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/settings", { cache: "no-store" });
      const parsed = GetSettingsResponseSchema.safeParse(await res.json());
      if (!res.ok || !parsed.success || !parsed.data.ok) throw new Error("settings");
      const values = parseTimeValues(parsed.data.data.values);
      store.current = createTimeStore(values, persistTimeChange, setState);
      setState(store.current.state());
      setStatus("ready");
    } catch {
      setStatus("error");
    }
  }, []);

  useEffect(() => {
    void load();
    setBrowserZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    void readPushState(browserPush).then((on) => setPush((cur) => ({ ...cur, on })));
  }, [load]);

  const togglePush = async () => {
    const turnOn = !push.on;
    setPush((cur) => ({ ...cur, busy: true, errorKey: null }));
    const result = await (turnOn ? turnPushOn(browserPush) : turnPushOff(browserPush));
    setPush(
      result.ok
        ? { on: turnOn, busy: false, errorKey: null }
        : { on: !turnOn, busy: false, errorKey: result.errorKey },
    );
  };

  return (
    <SettingsTimeView
      locale={locale}
      status={status}
      values={state.values}
      changedZone={state.changedZone}
      browserZone={browserZone}
      now={new Date()}
      failed={state.failed}
      push={push}
      actions={{
        onRefresh: () => {
          setStatus("loading");
          void load();
        },
        onRetry: (card) => void store.current?.retry(card),
        onZone: (value) => void store.current?.change({ key: "calendar.time_zone", value }),
        onTime: (change) => void store.current?.change(change),
        onDigest: () =>
          void store.current?.change({
            key: "notify.todo_digest_enabled",
            value: !state.values.digest,
          }),
        onPush: () => void togglePush(),
      }}
    />
  );
}
