"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { BankMailSetting } from "@my-wife/contracts";
import {
  ADDED_KEY,
  commitReceiptEmail,
  dropEmptyTab,
  initialDrafts,
  loadBankMail,
  needsSaving,
  newDraft,
  readCode,
  readSettings,
  recordStatement,
  saveAccount,
  startAccountTest,
  tasksDone,
  type AccountDraft,
  type DraftField,
} from "../lib/onboarding-mail";
import type { SetupProgress } from "../lib/onboarding";
import type { SetupStatus } from "./onboarding-wizard-view";
import type { MailAlerts, SetupMailViewProps } from "./setup-mail-view";

/** How often a waiting test read or confirmation code is read again. Not a user setting. */
const POLL_MS = 3000;

interface State {
  drafts: AccountDraft[];
  current: string;
  settings: BankMailSetting[];
  address: string;
  code: string | null;
  forwardingSent: boolean;
  alerts: MailAlerts;
  pending: SetupMailViewProps["pending"];
}

export interface UseBankMail {
  /** True while step 4 is open and the progress is read. */
  active: boolean;
  email: string;
  items: SetupProgress["items"];
  /** The setup answer `budget.first_account_bank`. */
  firstBank: unknown;
  refresh: () => Promise<void>;
}

/** Client state of step 4: its own reads, the account saves and the waits for mail. */
export function useBankMail({ active, email, items, firstBank, refresh }: UseBankMail) {
  const [status, setStatus] = useState<SetupStatus>("loading");
  const [state, setState] = useState<State | null>(null);
  // The saves run one after another and read the tabs as they are by then.
  const latest = useRef<State | null>(null);
  const stored = useRef(new Map<string, AccountDraft>());
  const queue = useRef<Promise<void>>(Promise.resolve());
  const added = useRef(0);
  // Bumped whenever the step is left, so late answers are dropped.
  const generation = useRef(0);
  const bank = useRef(firstBank);
  bank.current = firstBank;

  const update = useCallback((change: (s: State) => State) => {
    if (!latest.current) return;
    latest.current = change(latest.current);
    setState(latest.current);
  }, []);

  const load = useCallback(async () => {
    const run = ++generation.current;
    setStatus("loading");
    const found = await loadBankMail();
    if (run !== generation.current) return;
    if (!found) {
      setStatus("error");
      return;
    }
    const drafts = initialDrafts(found.accounts, bank.current);
    stored.current = new Map(drafts.filter((d) => d.id).map((d) => [d.key, d]));
    latest.current = {
      drafts,
      current: drafts[0]!.key,
      settings: found.settings,
      address: found.address,
      code: found.code,
      forwardingSent: false,
      alerts: {},
      pending: {},
    };
    setState(latest.current);
    setStatus("ready");
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
    return () => {
      generation.current++;
      latest.current = null;
      setState(null);
      setStatus("loading");
    };
  }, [active, load]);

  const settingOf = (accountId: string | null) =>
    latest.current?.settings.find((s) => s.bankAccountId === accountId);
  const withSetting = (s: State, setting: BankMailSetting): State => ({
    ...s,
    settings: [...s.settings.filter((x) => x.bankAccountId !== setting.bankAccountId), setting],
  });

  const persist = async (key: string) => {
    const run = generation.current;
    const draft = latest.current?.drafts.find((d) => d.key === key);
    if (!draft || !needsSaving(draft, stored.current.get(key), settingOf(draft.id))) return;
    const result = await saveAccount(draft);
    if (run !== generation.current) return;
    const { account } = result;
    if (account) {
      const issued = {
        id: account.id,
        maskedNumber: account.accountNumberMasked,
        fundingCode: account.fundingCode ?? "",
      };
      stored.current.set(key, { ...draft, ...issued });
      // Only what budget issued: the user may have typed on meanwhile.
      update((s) => ({
        ...s,
        drafts: s.drafts.map((d) => (d.key === key ? { ...d, ...issued } : d)),
      }));
    }
    update((s) => {
      const accounts = { ...s.alerts.accounts };
      if (result.ok) delete accounts[key];
      else accounts[key] = result.alert;
      const next = { ...s, alerts: { ...s.alerts, accounts } };
      return result.ok ? withSetting(next, result.setting) : next;
    });
    if (account) await refresh();
  };

  const enqueue = (job: () => Promise<void>) => {
    queue.current = queue.current.then(job, job);
  };

  const test = () => {
    if (latest.current?.pending.test) return;
    update((s) => ({
      ...s,
      pending: { ...s.pending, test: true },
      alerts: { ...s.alerts, test: undefined },
    }));
    enqueue(async () => {
      const run = generation.current;
      for (const draft of latest.current?.drafts ?? []) {
        const setting = settingOf(draft.id);
        if (!draft.id || setting?.testState === "read" || setting?.testState === "waiting") {
          continue;
        }
        const result = await startAccountTest(draft, setting);
        if (run !== generation.current) return;
        update((s) =>
          result.ok
            ? withSetting(s, result.setting)
            : { ...s, alerts: { ...s.alerts, test: result.alert.key } },
        );
      }
      update((s) => ({ ...s, pending: { ...s.pending, test: false } }));
    });
  };

  const done = tasksDone(items, state?.drafts);
  const waitingTest = state?.settings.some((s) => s.testState === "waiting") ?? false;
  const waitingCode = !!state?.forwardingSent && state.code === null && !done.forwarding;

  useEffect(() => {
    if (!waitingTest && !waitingCode) return;
    const run = generation.current;
    const timer = setInterval(async () => {
      if (waitingCode) {
        const code = await readCode();
        if (run === generation.current && code) update((s) => ({ ...s, code }));
      }
      if (waitingTest) {
        const settings = await readSettings();
        if (run !== generation.current || !settings) return;
        const answered = latest.current?.settings.some(
          (old) =>
            old.testState === "waiting" &&
            settings.find((s) => s.bankAccountId === old.bankAccountId)?.testState !== "waiting",
        );
        update((s) => ({ ...s, settings }));
        if (answered) await refresh();
      }
    }, POLL_MS);
    return () => clearInterval(timer);
    // `refresh` is a new function on every render and only reads the progress.
  }, [waitingTest, waitingCode, update]);

  const commit = async () => {
    if (done.commit || latest.current?.pending.commit) return;
    update((s) => ({
      ...s,
      pending: { ...s.pending, commit: true },
      alerts: { ...s.alerts, commit: undefined },
    }));
    const result = await commitReceiptEmail();
    if (result.ok) await refresh();
    update((s) => ({
      ...s,
      pending: { ...s.pending, commit: false },
      alerts: { ...s.alerts, commit: result.ok ? undefined : result.errorKey },
    }));
  };

  const confirmForwarding = async () => {
    if (latest.current?.pending.forwarding) return;
    update((s) => ({
      ...s,
      pending: { ...s.pending, forwarding: true },
      alerts: { ...s.alerts, forwarding: undefined },
    }));
    const ok = await recordStatement("forwarding_confirmation");
    if (ok) await refresh();
    update((s) => ({
      ...s,
      pending: { ...s.pending, forwarding: false },
      alerts: { ...s.alerts, forwarding: ok ? undefined : "onboarding.error.save" },
    }));
  };

  const view: Omit<SetupMailViewProps, "locale"> | null = state && {
    ...state,
    email,
    done,
    onCommit: () => void commit(),
    onPick: (key) =>
      update((s) => ({
        ...s,
        current: key,
        drafts: key === s.current ? s.drafts : dropEmptyTab(s.drafts, s.current),
      })),
    onAdd: () => {
      const key = `${ADDED_KEY}${++added.current}`;
      update((s) => ({
        ...s,
        current: key,
        drafts: [...dropEmptyTab(s.drafts, s.current), newDraft(key, "spending")],
      }));
    },
    onChange: (field: DraftField, value: string) =>
      update((s) => {
        const accounts = { ...s.alerts.accounts };
        delete accounts[s.current];
        return {
          ...s,
          alerts: { ...s.alerts, accounts },
          drafts: s.drafts.map((d) => (d.key === s.current ? { ...d, [field]: value } : d)),
        };
      }),
    onFieldDone: () => {
      const key = latest.current?.current;
      if (key) enqueue(() => persist(key));
    },
    // Without clipboard access the address can still be selected by hand.
    onCopy: (value) => void navigator.clipboard?.writeText(value).catch(() => undefined),
    onForwardSent: () => update((s) => ({ ...s, forwardingSent: true })),
    onForwardConfirm: () => void confirmForwarding(),
    onTest: test,
  };

  return {
    status: view ? status : status === "error" ? status : ("loading" as const),
    view,
    /** The tabs as they are now; undefined until step 4 has read them. */
    drafts: state?.drafts,
    retry: load,
  };
}
