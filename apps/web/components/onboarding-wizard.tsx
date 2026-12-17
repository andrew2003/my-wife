"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { signContract } from "../lib/contract";
import { translate, type Locale } from "../lib/i18n";
import {
  completeStep,
  doneSteps,
  loadSampleCycle,
  loadSetup,
  missingCount,
  pickLanguage,
  QUESTIONS,
  resumeStepNumber,
  savedValues,
  submitQuestions,
  type FormValues,
  type QuestionKey,
  type SampleCycle,
  type SettingValues,
  type SetupProgress,
} from "../lib/onboarding";
import { formatVnd } from "../lib/money-input";
import { readCalendarReturn } from "../lib/onboarding-connect";
import { LOCALE_COOKIE } from "../lib/session";
import type { Mode } from "../lib/theme";
import { ContractSigningView } from "./contract-signing-view";
import {
  OnboardingWizardView,
  type SetupPending,
  type SetupStatus,
} from "./onboarding-wizard-view";
import { ScreenState, stateKeys } from "./screen-state";
import { SetupConnectionsView } from "./setup-connections-view";
import { useConnections } from "./use-connections";

interface Failure {
  key: string;
  /** Answers to name in the message. */
  fields?: readonly QuestionKey[];
}
const SAVE_FAILED: Failure = { key: "onboarding.error.save" };

/** Client state of first-time setup: the open step, the step 2 form and the saves. */
export function OnboardingWizard(props: {
  locale: Locale;
  email: string;
  mode: Mode;
  artAvailable: boolean;
}) {
  const router = useRouter();
  const [locale, setLocale] = useState(props.locale);
  const [status, setStatus] = useState<SetupStatus>("loading");
  const [progress, setProgress] = useState<SetupProgress | null>(null);
  const [values, setValues] = useState<SettingValues>({});
  const [form, setForm] = useState<FormValues>({});
  const [saved, setSaved] = useState<FormValues>({});
  // Null until the user or the resume step chooses one.
  const [chosen, setChosen] = useState<number | null>(null);
  const [pending, setPending] = useState<SetupPending>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const step = chosen ?? 1;

  const googleReturn = useRef<{ errorKey: string | null } | null>(null);
  // Google sends the browser back to step 3 with the result in the address.
  useEffect(() => {
    const found = readCalendarReturn(window.location.search);
    if (!found) return;
    googleReturn.current = found;
    setChosen(3);
    router.replace("/onboarding");
  }, [router]);

  const load = useCallback(async () => {
    setStatus("loading");
    const found = await loadSetup();
    if (!found) {
      setStatus("error");
      return;
    }
    setProgress(found.progress);
    setValues(found.values);
    setSaved(savedValues(found.values));
    setForm(savedValues(found.values));
    setChosen((current) => current ?? resumeStepNumber(found.progress.resumeStep));
    setStatus("ready");
  }, []);
  useEffect(() => void load(), [load]);

  /** Done numbers and open items after a save; the old ones stay when the read fails. */
  const refresh = async () => {
    const found = await loadSetup();
    if (found) setProgress(found.progress);
  };

  const connections = useConnections({
    active: status === "ready" && step === 3,
    items: progress?.items ?? [],
    values,
    refresh,
    googleReturn,
  });

  const open = (next: number) => {
    if (pending) return;
    setFailure(null);
    setChosen(next);
  };

  const leave = async (button: "skip" | "continue") => {
    if (pending) return;
    if (step > 3) {
      open(step + 1);
      return;
    }
    const skipped = button === "skip";
    setFailure(null);
    setPending(button);
    let failed: Failure | null = null;
    if (step === 1) {
      if (!(await completeStep("tour", skipped))) failed = SAVE_FAILED;
    } else if (step === 3) {
      // The Do Not Disturb note is on this step; continuing records that it was shown.
      if (!(await completeStep("do_not_disturb", false))) failed = SAVE_FAILED;
    } else {
      const result = await submitQuestions(form, saved, skipped);
      if (!result.ok) {
        failed = { key: result.errorKey, ...("keys" in result ? { fields: result.keys } : {}) };
      } else if (!skipped) {
        setSaved(form);
      }
    }
    if (failed) {
      setFailure(failed);
    } else {
      setChosen(step + 1);
      await refresh();
    }
    setPending(null);
  };

  const language = async (next: Locale) => {
    if (pending || next === locale) return;
    setFailure(null);
    setPending(next);
    const ok = await pickLanguage(next, locale, (value) => {
      setLocale(value);
      document.cookie = `${LOCALE_COOKIE}=${value}; path=/; max-age=31536000; samesite=lax`;
    });
    setPending(null);
    // The server renders the document language and title.
    if (ok) router.refresh();
    else setFailure(SAVE_FAILED);
  };

  const number = (key: "budget.default_cycle_total_vnd" | "budget.cycle_weeks") => {
    const value = values[key];
    return typeof value === "number" ? value : null;
  };
  const defaultTotal = number("budget.default_cycle_total_vnd");
  const fieldName = (key: QuestionKey) =>
    translate(locale, QUESTIONS.find((q) => q.key === key)!.labelKey);

  return (
    <OnboardingWizardView
      locale={locale}
      email={props.email}
      mode={props.mode}
      artAvailable={props.artAvailable}
      status={status === "ready" && step === 3 ? connections.status : status}
      step={step}
      done={doneSteps(progress?.items ?? [])}
      missingLeft={missingCount(step, progress?.missing ?? [])}
      form={form}
      placeholders={{
        cycleTotal: defaultTotal === null ? "" : formatVnd(defaultTotal),
        cycleWeeks: String(number("budget.cycle_weeks") ?? ""),
      }}
      pending={pending}
      alert={
        failure
          ? translate(locale, failure.key, {
              field: (failure.fields ?? []).map(fieldName).join(", "),
            })
          : null
      }
      connections={
        connections.view ? <SetupConnectionsView locale={locale} {...connections.view} /> : null
      }
      contract={step === 5 ? <Commitment locale={locale} /> : null}
      onStep={open}
      onLanguage={(next) => void language(next)}
      onChange={(key, value) => setForm((f) => ({ ...f, [key]: value }))}
      onBack={() => open(step - 1)}
      onSkip={() => void leave("skip")}
      onContinue={() => void leave("continue")}
      onRetry={() => void (status === "error" ? load() : connections.retry())}
    />
  );
}

/** Step 5: the contract of the first cycle draft, then Home. */
function Commitment({ locale }: { locale: Locale }) {
  // Undefined while the draft is read, null when there is none.
  const [draft, setDraft] = useState<SampleCycle | null | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [agreed, setAgreed] = useState(false);
  const [signing, setSigning] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setDraft(undefined);
    void loadSampleCycle().then((found) => {
      if (live) setDraft(found);
    });
    return () => {
      live = false;
    };
  }, [attempt]);

  const keys = stateKeys("contract.page", { error: "contract.error.no_cycle" });
  if (draft === undefined) return <ScreenState locale={locale} kind="loading" keys={keys} />;
  if (draft === null) {
    return (
      <ScreenState
        locale={locale}
        kind="error"
        keys={keys}
        onRetry={() => setAttempt((n) => n + 1)}
      />
    );
  }

  const sign = async () => {
    setErrorKey(null);
    setSigning(true);
    const result = await signContract(draft.cycle.id);
    if (result.ok) {
      // A full load, so the layout puts the app shell back around Home.
      window.location.assign("/");
      return;
    }
    setSigning(false);
    setErrorKey(result.errorKey);
  };

  return (
    <ContractSigningView
      locale={locale}
      budget={draft}
      agreed={agreed}
      busy={signing}
      errorKey={errorKey}
      onAgreeChange={setAgreed}
      onSign={() => void sign()}
    />
  );
}
