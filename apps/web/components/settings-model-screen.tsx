"use client";

import { useEffect, useRef, useState } from "react";
import type { Locale } from "../lib/i18n";
import { createModelStore, type ModelState } from "../lib/settings-model";
import { SettingsModelView } from "./settings-model-view";

/** The model and key section: loads once, then saves or tests on the button. */
export function SettingsModelScreen({ locale }: { locale: Locale }) {
  const [state, setState] = useState<ModelState>(() => createModelStore(() => {}).state());
  const store = useRef<ReturnType<typeof createModelStore> | null>(null);

  useEffect(() => {
    store.current = createModelStore(setState);
    void store.current.load();
  }, []);

  return (
    <SettingsModelView
      locale={locale}
      state={state}
      now={new Date()}
      actions={{
        onKeyButton: () => void store.current?.keyButton(),
        onDraft: (text) => store.current?.draft(text),
        onTest: () => void store.current?.test(),
        onRefresh: () => void store.current?.load(),
      }}
    />
  );
}
