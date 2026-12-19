"use client";

import type { Memory } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { loadTimeZone } from "../lib/budget-overview";
import type { Locale } from "../lib/i18n";
import { checkFact, createWriteGuard, deleteMemory, loadMemories, saveMemory } from "../lib/memory";
import { MemoryView, type MemoryActions, type MemoryStatus } from "./memory-view";

/**
 * The memory section: lists the confirmed facts and writes every change to ai at once. After a
 * write the list is read again, so the screen shows what the server kept. A refused write
 * leaves the saved text in place and shows one alert line with a retry.
 */
export function MemoryScreen({ locale }: { locale: Locale }) {
  const [status, setStatus] = useState<MemoryStatus>("loading");
  const [memories, setMemories] = useState<Memory[]>([]);
  const [maxFactLength, setMax] = useState(1);
  const [timeZone, setTimeZone] = useState("UTC");
  const [open, setOpen] = useState<Record<string, string>>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const guard = useRef(createWriteGuard());

  const load = useCallback(async () => {
    const [res, zone] = await Promise.all([loadMemories(), loadTimeZone()]);
    if (res.status === "ready") {
      setMemories(res.memories);
      setMax(res.maxFactLength);
      setTimeZone(zone);
    }
    setStatus(res.status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const closeRow = (id: string) =>
    setOpen((cur) => {
      const { [id]: _gone, ...rest } = cur;
      return rest;
    });

  /** Runs a write for one row (one at a time); on success reads the list again. */
  const write = async (id: string, run: () => Promise<{ ok: boolean; error?: string }>) => {
    await guard.current.run(async () => {
      setBusy(id);
      setAlert(null);
      const result = await run();
      if (result.ok) {
        closeRow(id);
        await load();
      } else {
        setAlert(result.error ?? "failed");
        if (result.error === "memory_not_found") await load();
      }
      setBusy(null);
      return result.ok;
    });
  };

  const actions: MemoryActions = {
    onRefresh: () => {
      setStatus("loading");
      void load();
    },
    onEdit: (memory) => {
      setAlert(null);
      setOpen((cur) => ({ ...cur, [memory.id]: memory.fact }));
    },
    onDraft: (id, text) => setOpen((cur) => ({ ...cur, [id]: text })),
    onLock: (memory) => {
      const draft = open[memory.id] ?? memory.fact;
      if (draft.trim() === memory.fact) {
        closeRow(memory.id);
        return;
      }
      const refused = checkFact(draft, maxFactLength);
      if (refused !== null) {
        guard.current.forget();
        setAlert(refused);
        return;
      }
      void write(memory.id, () => saveMemory(memory.id, draft.trim()));
    },
    onDelete: (memory) => void write(memory.id, () => deleteMemory(memory.id)),
    onRetry: () => void guard.current.retry(),
  };

  return (
    <MemoryView
      locale={locale}
      status={status}
      memories={memories}
      maxFactLength={maxFactLength}
      timeZone={timeZone}
      open={open}
      alert={alert}
      busy={busy}
      actions={actions}
    />
  );
}
