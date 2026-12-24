"use client";

import { useCallback, useEffect, useState } from "react";
import { clearRemarkFacts, publishRemarkFacts } from "../lib/companion-facts";
import type { Locale } from "../lib/i18n";
import {
  addRequest,
  cancelLevelChange,
  changeLevel,
  createRoutine,
  deleteRoutine,
  editDraftOf,
  editRequest,
  EMPTY_DRAFT,
  IDLE_UI,
  loadRoutinesRemarkFacts,
  loadRoutinesScreen,
  pickLevel,
  updateRoutine,
  type RoutinesData,
  type RoutinesUi,
} from "../lib/routines";
import { createWakeCommit } from "../lib/wake-consent";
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
      patch({ busy: false, errorId: id });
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
    toggleEdit: (routine, shownName) =>
      patch(
        ui.editId === routine.id
          ? { editId: null, editDraft: null, errorId: null }
          : { editId: routine.id, editDraft: editDraftOf(routine, shownName), errorId: null },
      ),
    setEdit: (next) =>
      setUi((now) => (now.editDraft ? { ...now, editDraft: { ...now.editDraft, ...next } } : now)),
    done: (routine, shownName) => {
      if (!ui.editDraft) return;
      const closed = { editId: null, editDraft: null };
      const body = editRequest(routine, shownName, ui.editDraft);
      if (!body) patch({ errorId: routine.id });
      else if (Object.keys(body).length === 0) patch({ ...closed, errorId: null });
      else void run(routine.id, updateRoutine(routine.id, body), closed);
    },
    remove: (id) => void run(id, deleteRoutine(id), { editId: null, editDraft: null }),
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
