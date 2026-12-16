"use client";

import type { CustomCommandInput, SystemCommand } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  createCustom,
  deleteCustom,
  draftFromCustom,
  draftToInput,
  EMPTY_DRAFT,
  isReady,
  loadCommands,
  normalizeName,
  replaceCustom,
  type CmdDraft,
  type WriteResult,
} from "../lib/commands";
import type { Locale } from "../lib/i18n";
import { CommandsView, type CommandsActions, type CommandsStatus } from "./commands-view";

/**
 * The chat commands section: loads both lists, and every write goes to ai at once. After a
 * write the lists are read again, so the screen always shows what the server kept. A refused
 * write leaves the list as it was and shows one alert line with a retry.
 */
export function CommandsScreen({ locale }: { locale: Locale }) {
  const [status, setStatus] = useState<CommandsStatus>("loading");
  const [custom, setCustom] = useState<CustomCommandInput[]>([]);
  const [system, setSystem] = useState<SystemCommand[]>([]);
  const [form, setForm] = useState<CmdDraft | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tryText, setTryText] = useState("");
  const lastWrite = useRef<{ run: () => Promise<WriteResult>; closesForm: boolean } | null>(null);

  const load = useCallback(async () => {
    const res = await loadCommands();
    if (res.status === "ready") {
      setCustom(res.custom);
      setSystem(res.system);
    }
    setStatus(res.status);
    return res.status === "ready";
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Runs a write; on success reads the lists again (and closes the form after a save), on
   * refusal keeps the write for the retry.
   */
  const write = async (run: () => Promise<WriteResult>, closesForm = false): Promise<boolean> => {
    lastWrite.current = { run, closesForm };
    setBusy(true);
    setAlert(null);
    const result = await run();
    if (result.ok) {
      if (closesForm) setForm(null);
      await load();
    }
    setBusy(false);
    if (!result.ok) setAlert(result.error);
    return result.ok;
  };

  const save = async () => {
    if (!form || !isReady(form, custom, system, locale)) return;
    const previous = custom.find((c) => c.name === form.orig);
    const input = draftToInput(form, system, previous, locale);
    if (!input) return;
    await write(() => (previous ? replaceCustom(previous.name, input) : createCustom(input)), true);
  };

  const actions: CommandsActions = {
    onRefresh: () => {
      setStatus("loading");
      void load();
    },
    onToggleForm: () => setForm((f) => (f ? null : EMPTY_DRAFT)),
    onPickKind: (kind) => setForm((f) => (f ? { ...f, kind } : f)),
    onName: (raw) => setForm((f) => (f ? { ...f, name: normalizeName(raw) } : f)),
    onBody: (body) => setForm((f) => (f ? { ...f, body } : f)),
    onSave: () => void save(),
    onCancel: () => setForm(null),
    onToggle: (command) =>
      void write(() => replaceCustom(command.name, { ...command, enabled: !command.enabled })),
    onEdit: (command) => setForm(draftFromCustom(command, system, locale)),
    onDelete: (command) => void write(() => deleteCustom(command.name)),
    onRetry: () => {
      const last = lastWrite.current;
      if (last) void write(last.run, last.closesForm);
    },
    onTry: setTryText,
  };

  return (
    <CommandsView
      locale={locale}
      status={status}
      custom={custom}
      system={system}
      form={form}
      alert={alert}
      busy={busy}
      tryText={tryText}
      actions={actions}
    />
  );
}
