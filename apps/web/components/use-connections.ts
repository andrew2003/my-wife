"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SETTINGS, type ChannelKind } from "@my-wife/contracts";
import { deviceFrameAnalyzer, selectDelegate } from "../lib/camera-monitor";
import type { SettingValues, SetupProgress } from "../lib/onboarding";
import {
  CHANNEL_FIELDS,
  checkCamera,
  chosenZone,
  codeDigits,
  confirmBotCode,
  connectApple,
  connectBot,
  enablePush,
  grantCameraConsent,
  initialConnect,
  loadConnections,
  rowsDone,
  saveKey,
  saveTimeZone,
  startGoogle,
  type CheckId,
  type ConnectFields,
  type ConnectState,
  type FieldId,
} from "../lib/onboarding-connect";
import { subscribeToPush } from "../lib/push-subscription";
import type { SetupStatus } from "./onboarding-wizard-view";
import type { SetupConnectionsViewProps } from "./setup-connections-view";

const FIELD_ROWS: Record<FieldId, CheckId> = {
  telegramToken: "chat",
  telegramUsername: "chat",
  discordToken: "chat",
  discordAppId: "chat",
  discordPublicKey: "chat",
  code: "chat",
  apiKey: "key",
  zoneName: "timeZone",
  appleId: "calendar",
  applePassword: "calendar",
};

const noAlert = (state: ConnectState, id: CheckId): ConnectState => {
  const alerts = { ...state.alerts };
  delete alerts[id];
  return { ...state, alerts };
};
const withAlert = (state: ConnectState, id: CheckId, key: string): ConnectState => ({
  ...state,
  alerts: { ...state.alerts, [id]: key },
});
const cleared = (fields: ConnectFields, keys: readonly FieldId[]): ConnectFields => {
  const next = { ...fields };
  for (const key of keys) next[key] = "";
  return next;
};
const BOT_FIELDS: readonly FieldId[] = [
  ...CHANNEL_FIELDS.telegram,
  ...CHANNEL_FIELDS.discord,
  "code",
];

export interface UseConnections {
  /** True while step 3 is open and the progress and settings are read. */
  active: boolean;
  items: SetupProgress["items"];
  values: SettingValues;
  /** Reads the progress again after a check. */
  refresh: () => Promise<void>;
  /** The result of a Google calendar return that is still to be shown. */
  googleReturn: { current: { errorKey: string | null } | null };
}

/** Client state of step 3: its own reads, the five checks and the camera stream. */
export function useConnections({ active, items, values, refresh, googleReturn }: UseConnections) {
  const [status, setStatus] = useState<SetupStatus>("loading");
  const [state, setState] = useState<ConnectState | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  // Bumped whenever the step is left, so late answers and streams are dropped.
  const generation = useRef(0);
  const latest = useRef({ items, values });
  latest.current = { items, values };

  const stopCamera = () => {
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
  };

  const load = useCallback(async () => {
    const run = ++generation.current;
    setStatus("loading");
    const found = await loadConnections();
    if (run !== generation.current) return;
    if (!found) {
      setStatus("error");
      return;
    }
    const zone = latest.current.values["calendar.time_zone"];
    let next = initialConnect({
      ...found,
      items: latest.current.items,
      savedZone: typeof zone === "string" ? zone : SETTINGS["calendar.time_zone"].default,
      browserZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    const back = googleReturn.current;
    if (back) {
      googleReturn.current = null;
      next = { ...next, calendarKind: "google" };
      if (back.errorKey) next = withAlert(next, "calendar", back.errorKey);
    }
    setState(next);
    setStatus("ready");
  }, [googleReturn]);

  useEffect(() => {
    if (!active) return;
    void load();
    return () => {
      generation.current++;
      stopCamera();
      setState(null);
      setStatus("loading");
    };
  }, [active, load]);

  /** An update that is dropped once the step has been left. */
  const updater = () => {
    const run = generation.current;
    return (change: (current: ConnectState) => ConnectState) => {
      if (run === generation.current) setState((current) => current && change(current));
    };
  };

  const busy = (update: ReturnType<typeof updater>, id: CheckId, on: boolean) =>
    update((s) => ({ ...s, pending: { ...s.pending, [id]: on } }));

  const field = (id: FieldId, value: string) => {
    updater()((s) => ({
      ...noAlert(s, FIELD_ROWS[id]),
      fields: { ...s.fields, [id]: id === "code" ? codeDigits(value) : value },
    }));
  };

  const channel = (next: ChannelKind) => {
    updater()((s) =>
      s.channel === next
        ? s
        : {
            ...noAlert(s, "chat"),
            channel: next,
            stage2: null,
            fields: cleared(s.fields, BOT_FIELDS),
          },
    );
  };

  const checkPermission = async (update: ReturnType<typeof updater>) => {
    const run = generation.current;
    const push = enablePush({
      requestPermission: () => Notification.requestPermission(),
      subscribe: subscribeToPush,
    });
    const camera = await checkCamera({
      getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
      showPreview: async (opened) => {
        const element = video.current;
        if (run !== generation.current || !element) {
          opened.getTracks().forEach((track) => track.stop());
          throw new Error("setup step left");
        }
        stopCamera();
        stream.current = opened;
        element.srcObject = opened;
        update((s) => ({ ...s, preview: true }));
        // Playing means a frame has arrived.
        await element.play();
        return element;
      },
      analyzer: deviceFrameAnalyzer(selectDelegate({ webglAvailable: false, forced: "cpu" })),
      now: () => Date.now(),
    });
    const recorded = camera.ok ? await grantCameraConsent() : camera;
    if (!recorded.ok) update((s) => withAlert(s, "permission", recorded.errorKey));
    else await refresh();
    const notified = await push;
    if (!notified.ok && recorded.ok) {
      update((s) => withAlert(s, "permission", notified.errorKey));
    }
  };

  const run = async (id: CheckId) => {
    if (!state || state.pending[id]) return;
    const update = updater();
    const { fields } = state;
    update((s) => noAlert(s, id));
    busy(update, id, true);
    if (id === "chat") {
      const target = state.channel;
      const result = await connectBot(target, fields);
      if (result.ok) {
        update((s) => ({
          ...s,
          // New credentials drop the earlier link until the new code is confirmed.
          linked: { ...s.linked, [target]: false },
          stage2: { channel: target, interactionsUrl: result.interactionsUrl },
          fields: { ...s.fields, code: "" },
        }));
        await refresh();
      } else update((s) => withAlert(s, id, result.errorKey));
    } else if (id === "key") {
      const result = await saveKey(fields.apiKey);
      if (result.ok) {
        update((s) => ({ ...s, keyResult: result.result, fields: { ...s.fields, apiKey: "" } }));
        await refresh();
      } else update((s) => ({ ...withAlert(s, id, result.errorKey), keyResult: null }));
    } else if (id === "timeZone") {
      const zone = chosenZone(state);
      const result = await saveTimeZone(zone);
      if (result.ok) {
        update((s) => ({ ...s, confirmedZone: zone }));
        await refresh();
      } else update((s) => withAlert(s, id, result.errorKey));
    } else if (id === "calendar" && state.calendarKind === "google") {
      const result = await startGoogle();
      if (result.ok) {
        // The button stays busy while the browser leaves for Google.
        window.location.assign(result.url);
        return;
      }
      update((s) => withAlert(s, id, result.errorKey));
    } else if (id === "calendar") {
      const result = await connectApple(fields.appleId, fields.applePassword);
      if (result.ok) {
        update((s) => ({
          ...s,
          calendar: { ...s.calendar, apple: true },
          fields: cleared(s.fields, ["appleId", "applePassword"]),
        }));
      } else update((s) => withAlert(s, id, result.errorKey));
    } else {
      await checkPermission(update);
    }
    busy(update, id, false);
  };

  const confirm = async () => {
    if (!state?.stage2 || state.pending.chat) return;
    const update = updater();
    const target = state.stage2.channel;
    update((s) => noAlert(s, "chat"));
    busy(update, "chat", true);
    const result = await confirmBotCode(target, state.fields.code);
    if (result.ok) {
      update((s) => ({
        ...s,
        linked: { ...s.linked, [target]: true },
        stage2: null,
        fields: cleared(s.fields, BOT_FIELDS),
      }));
      await refresh();
    } else update((s) => withAlert(s, "chat", result.errorKey));
    busy(update, "chat", false);
  };

  const view: Omit<SetupConnectionsViewProps, "locale"> | null = state && {
    state,
    done: rowsDone(items, state.calendar),
    videoRef: video,
    onChannel: channel,
    onZoneChoice: (choice) => updater()((s) => ({ ...noAlert(s, "timeZone"), zoneChoice: choice })),
    onCalendarKind: (kind) => updater()((s) => ({ ...noAlert(s, "calendar"), calendarKind: kind })),
    onField: field,
    onRun: (id) => void run(id),
    onConfirm: () => void confirm(),
    // Without clipboard access the address can still be selected by hand.
    onCopy: (value) => void navigator.clipboard?.writeText(value).catch(() => undefined),
  };

  return { status: view ? status : status === "error" ? status : "loading", view, retry: load };
}
