"use client";

import { useEffect, useRef, useState } from "react";
import type { Locale } from "../lib/i18n";
import { createPrivacyStore, type CameraAccess, type PrivacyState } from "../lib/settings-privacy";
import { SettingsPrivacyView } from "./settings-privacy-view";
import { useSignOut } from "./use-sign-out";

const browserCamera: CameraAccess = {
  getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  watch: async (onState) => {
    // Rejects in a browser that cannot report the camera permission.
    const status = await navigator.permissions.query({ name: "camera" as PermissionName });
    const report = () => onState(status.state);
    status.addEventListener("change", report);
    report();
    return () => status.removeEventListener("change", report);
  },
};

/** Privacy and data: what was agreed, the camera permission and the account. */
export function SettingsPrivacyScreen({ locale, email }: { locale: Locale; email: string }) {
  const [state, setState] = useState<PrivacyState>(() =>
    createPrivacyStore(() => {}, { camera: browserCamera }).state(),
  );
  const store = useRef<ReturnType<typeof createPrivacyStore> | null>(null);
  const [signOutState, onSignOut] = useSignOut();

  useEffect(() => {
    const current = createPrivacyStore(setState, { camera: browserCamera });
    store.current = current;
    void current.start();
    return current.stop;
  }, []);

  return (
    <SettingsPrivacyView
      locale={locale}
      state={state}
      email={email}
      signOutState={signOutState}
      actions={{
        onToggle: (kind) => void store.current?.toggle(kind),
        onGrantCamera: () => void store.current?.grantCamera(),
        onRetry: () => void store.current?.load(),
        onSignOut,
      }}
    />
  );
}
