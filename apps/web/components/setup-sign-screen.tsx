"use client";

import { useEffect, useState } from "react";
import { loadSigningCycle, signContract, type SigningCycle } from "../lib/contract";
import type { Locale } from "../lib/i18n";
import { ScreenState, stateKeys } from "./screen-state";
import { SetupSignView, type SignAlert } from "./setup-sign-view";

/** Step 5: the commitment, signed for the first cycle draft, then Home. */
export function SetupSignScreen({ locale }: { locale: Locale }) {
  // Undefined while the cycle is read.
  const [cycle, setCycle] = useState<SigningCycle | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [agreed, setAgreed] = useState(false);
  const [signing, setSigning] = useState(false);
  const [alert, setAlert] = useState<SignAlert | null>(null);

  useEffect(() => {
    let live = true;
    setCycle(undefined);
    void loadSigningCycle().then((found) => {
      if (live) setCycle(found);
    });
    return () => {
      live = false;
    };
  }, [attempt]);

  if (!cycle?.ok) {
    const noCycle = cycle?.errorKey === "onboarding.sign.error.noCycle";
    const keys = noCycle
      ? stateKeys("onboarding.sign", { error: "onboarding.sign.error.noCycle" })
      : stateKeys("onboarding.sign");
    return cycle ? (
      <ScreenState
        locale={locale}
        kind="error"
        keys={keys}
        onRetry={() => setAttempt((n) => n + 1)}
      />
    ) : (
      <ScreenState locale={locale} kind="loading" keys={keys} />
    );
  }

  const sign = async () => {
    setAlert(null);
    setSigning(true);
    const result = await signContract(cycle.cycleId);
    if (result.ok) {
      // A full load, so the layout puts the app shell back around Home.
      window.location.assign("/");
      return;
    }
    setSigning(false);
    setAlert({ key: result.errorKey, ...(result.missing ? { missing: result.missing } : {}) });
  };

  return (
    <SetupSignView
      locale={locale}
      agreed={agreed}
      busy={signing}
      alert={alert}
      onToggle={() => setAgreed((on) => !on)}
      onSign={() => void sign()}
    />
  );
}
