"use client";

import { useCallback, useEffect, useState } from "react";
import { clearRemarkFacts, publishRemarkFacts } from "../lib/companion-facts";
import type { Locale } from "../lib/i18n";
import {
  addRequest,
  cancelLevelChange,
  changeLevel,
  createRoutine,
  EMPTY_DRAFT,
  IDLE_UI,
  loadRoutinesRemarkFacts,
  loadRoutinesScreen,
  pickLevel,
  type RoutinesData,
  type RoutinesUi,
} from "../lib/routines";
import { createWakeCommit, createWakeEdit } from "../lib/wake-consent";
import type { RoutinesActions } from "./routine-card";
import { RoutinesView, type RoutinesStatus } from "./routines-view";

/** Loads the routines and sends one write at a time; the server decides, the screen re-reads. */
export function RoutinesScreen({ locale }: { locale: Locale }) {
  const [status, setStatus] = useState<RoutinesStatus>("loading");
  const [data, setData] = useState<RoutinesData | null>(null);
  const [ui, setUi] = useState<RoutinesUi>(IDLE_UI);
  const patch = (next: Partial<RoutinesUi>) => setUi((now) => ({ ...now, ...next }));

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setStatus("loading");
    const res = await loadRoutinesScreen();
    // A failed re-read after a write keeps what is on screen.
    if (res.status === "error") {
      if (!quiet) setStatus("error");
      return;
    }
    setData(res.data);
    setStatus(res.status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const [wakeCommit] = useState(() => createWakeCommit({ patch, reload: () => load(true) }));
  const [wakeEdit] = useState(() => createWakeEdit({ patch, reload: () => load(true) }));

  // The companion remark; read again after a reload or a saved change.
  useEffect(() => {
    if (status === "loading") return;
    let cancelled = false;
    void loadRoutinesRemarkFacts().then((facts) => {
      if (!cancelled) publishRemarkFacts("routines", facts);
    });
    return () => {
      cancelled = true;
    };
  }, [status, data]);
  useEffect(() => () => clearRemarkFacts("routines"), []);

  /** Runs one write; `done` is the UI change of a success. */
  const run = async (id: string, write: Promise<boolean>, done: Partial<RoutinesUi> = {}) => {
    patch({ busy: true, errorId: null });
    if (!(await write)) {
      patch({ busy: false, errorId: id, errorKey: null });
      return;
    }
    await load(true);
    patch({ busy: false, ...done });
  };

  const actions: RoutinesActions = {
    toggleAdd: () => patch({ addOpen: !ui.addOpen, errorId: null }),
    setAdd: (next) => setUi((now) => ({ ...now, addDraft: { ...now.addDraft, ...next } })),
    save: () => {
      const body = addRequest(ui.addDraft);
      if (body) {
        void run("add", createRoutine(body), { addOpen: false, addDraft: EMPTY_DRAFT });
      }
    },
    toggleEdit: wakeEdit.toggle,
    setEdit: (next) => {
      setUi((now) => (now.editDraft ? { ...now, editDraft: { ...now.editDraft, ...next } } : now));
      wakeEdit.change(next);
    },
    done: (routine, shownName) => {
      if (ui.editDraft) void wakeEdit.done(routine, shownName, ui.editDraft);
    },
    remove: (id) => void wakeEdit.remove(id),
    allowEdit: () => void wakeEdit.allow(),
    cancelEditConsent: wakeEdit.cancel,
    pick: (routine, level) => {
      const action = pickLevel(routine, level);
      if (action.type === "confirm") void wakeCommit.open(routine);
      else wakeCommit.dismiss();
      if (action.type === "cancel") void run(routine.id, cancelLevelChange(routine.id));
      if (action.type === "change") {
        const change = changeLevel(routine.id, action.from, action.to);
        void run(
          routine.id,
          change.then((outcome) => outcome === "changed"),
        );
      }
    },
    allow: () => void wakeCommit.allow(),
    confirm: (routine) => void wakeCommit.commit(routine),
    cancelConfirm: wakeCommit.dismiss,
    cancelPending: (id) => void run(id, cancelLevelChange(id)),
    retry: () => void load(),
  };

  return <RoutinesView locale={locale} status={status} data={data} ui={ui} actions={actions} />;
}
