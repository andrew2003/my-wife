"use client";

import { useCallback, useEffect, useState } from "react";
import type { Locale } from "../lib/i18n";
import { loadCommitment, type CommitmentResult } from "../lib/settings-commitment";
import { SettingsCommitmentView } from "./settings-commitment-view";

/** The commitment section: reads each value from its owning service; nothing is written. */
export function SettingsCommitmentScreen({ locale }: { locale: Locale }) {
  const [result, setResult] = useState<CommitmentResult | null>(null);

  const load = useCallback(async () => setResult(await loadCommitment()), []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <SettingsCommitmentView
      locale={locale}
      status={result?.status ?? "loading"}
      data={result?.status === "ready" ? result.data : null}
      onRefresh={() => {
        setResult(null);
        void load();
      }}
    />
  );
}
