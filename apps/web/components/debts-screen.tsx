"use client";

import { SETTINGS, type Debt } from "@my-wife/contracts";
import { useCallback, useEffect, useState } from "react";
import { loadTimeZone } from "../lib/budget-overview";
import { canSaveDebt, closeDebt, createDebt, loadDebts } from "../lib/debts";
import type { Locale } from "../lib/i18n";
import { DebtsView, type DebtsViewProps } from "./debts-view";

/** Loads the debts and the user's time zone, then adds and closes debts on this one screen. */
export function DebtsScreen({ locale }: { locale: Locale }) {
  const [status, setStatus] = useState<DebtsViewProps["status"]>("loading");
  const [debts, setDebts] = useState<Debt[]>([]);
  const [timeZone, setTimeZone] = useState<string>(SETTINGS["calendar.time_zone"].default);
  const [formOpen, setFormOpen] = useState(false);
  const [kind, setKind] = useState<Debt["kind"]>("receivable");
  const [person, setPerson] = useState("");
  const [amount, setAmount] = useState("");
  const [dueDay, setDueDay] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [formErrorKey, setFormErrorKey] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; key: string } | null>(null);

  const load = useCallback(async () => {
    setStatus("loading");
    const [res, zone] = await Promise.all([loadDebts(), loadTimeZone()]);
    setTimeZone(zone);
    if (res.status === "ready") setDebts(res.debts);
    setStatus(res.status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** The server is the truth: read the list again without the loading state. */
  const reload = async () => {
    const res = await loadDebts();
    if (res.status === "ready") setDebts(res.debts);
  };

  const save = async () => {
    if (!canSaveDebt(person, amount)) return;
    setBusyId("save");
    setFormErrorKey(null);
    const res = await createDebt({ kind, person, amount, dueDay, timeZone });
    if (res.ok) {
      // A saved form starts over, as on the artboard: "Lent to a friend" is pressed again.
      setKind("receivable");
      setPerson("");
      setAmount("");
      setDueDay("");
      setFormOpen(false);
      await reload();
    } else setFormErrorKey(res.errorKey);
    setBusyId(null);
  };

  const close = async (debt: Debt) => {
    setBusyId(debt.id);
    setRowError(null);
    const res = await closeDebt(debt);
    if (!res.ok) setRowError({ id: debt.id, key: res.errorKey });
    await reload();
    setBusyId(null);
  };

  return (
    <DebtsView
      locale={locale}
      status={status}
      debts={debts}
      timeZone={timeZone}
      formOpen={formOpen}
      kind={kind}
      person={person}
      amount={amount}
      dueDay={dueDay}
      busyId={busyId}
      formErrorKey={formErrorKey}
      rowError={rowError}
      onRetry={() => void load()}
      onToggleForm={() => {
        setFormOpen((open) => !open);
        setFormErrorKey(null);
      }}
      onKind={setKind}
      onPerson={setPerson}
      onAmount={setAmount}
      onDueDay={setDueDay}
      onSave={() => void save()}
      onClose={(debt) => void close(debt)}
    />
  );
}
