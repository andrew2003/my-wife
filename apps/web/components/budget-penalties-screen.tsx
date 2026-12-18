"use client";

import type { EvidenceKind } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  canSendAnswer,
  emptyDraft,
  loadPenaltiesScreen,
  precheckFile,
  reloadFaults,
  submitAnswer,
  type AnswerDraft,
  type FaultFilter,
  type FaultQuery,
  type FileDraft,
  type PenaltiesData,
} from "../lib/budget-penalties";
import type { Locale } from "../lib/i18n";
import { BudgetPenaltiesView, type BudgetPenaltiesViewProps } from "./budget-penalties-view";

/** Reads one file as base64 without the data-URL prefix. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.readAsDataURL(file);
  });
}

/** Loads the tab, filters the faults and sends a reason with its evidence in one request. */
export function BudgetPenaltiesScreen({ locale }: { locale: Locale }) {
  const [status, setStatus] = useState<BudgetPenaltiesViewProps["status"]>("loading");
  const [data, setData] = useState<PenaltiesData | null>(null);
  const [query, setQuery] = useState<FaultQuery>({ status: "all", week: null });
  const [now, setNow] = useState(() => new Date(0));
  const [openId, setOpenId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, AnswerDraft>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorKeys, setErrorKeys] = useState<Record<string, string>>({});
  const queryRef = useRef(query);
  queryRef.current = query;

  const load = useCallback(async () => {
    setStatus("loading");
    const res = await loadPenaltiesScreen(queryRef.current);
    setNow(new Date());
    if (res.status === "ready") setData(res.data);
    setStatus(res.status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** The server is the truth: read the list and the summary again, keeping what is on screen. */
  const refresh = async (next: FaultQuery) => {
    const res = await reloadFaults(next);
    if (res) {
      setNow(new Date());
      setData((prev) => (prev ? { ...prev, faults: res.faults, summary: res.summary } : prev));
    } else setStatus("error");
  };

  const draftOf = (id: string) => drafts[id] ?? emptyDraft();
  const patch = (id: string, change: Partial<AnswerDraft>) =>
    setDrafts((prev) => ({ ...prev, [id]: { ...(prev[id] ?? emptyDraft()), ...change } }));

  const pick = (next: FaultQuery) => {
    setQuery(next);
    setOpenId(null);
    void refresh(next);
  };

  const onFiles = async (id: string, files: File[]) => {
    const max = data?.maxFileMb ?? 0;
    const added: FileDraft[] = await Promise.all(
      files.map(async (file, index) => {
        const refusalKey = precheckFile(file, max);
        return {
          id: `${Date.now()}-${index}-${file.name}`,
          name: file.name,
          mimeType: file.type,
          dataBase64: refusalKey ? null : await readBase64(file).catch(() => null),
          refusalKey,
        };
      }),
    );
    setDrafts((prev) => {
      const draft = prev[id] ?? emptyDraft();
      return { ...prev, [id]: { ...draft, files: [...draft.files, ...added] } };
    });
  };

  const onSend = async (id: string) => {
    const draft = draftOf(id);
    if (!canSendAnswer(draft)) return;
    setBusyId(id);
    setErrorKeys((prev) => {
      const { [id]: _removed, ...rest } = prev;
      return rest;
    });
    const res = await submitAnswer(id, draft);
    if (res.ok) {
      setOpenId(null);
      setDrafts((prev) => {
        const { [id]: _removed, ...rest } = prev;
        return rest;
      });
      await reloadAll();
    } else setErrorKeys((prev) => ({ ...prev, [id]: res.errorKey }));
    setBusyId(null);
  };

  /** After a send the faults, the summary and the penalty rows are read again. */
  const reloadAll = async () => {
    const res = await loadPenaltiesScreen(queryRef.current);
    if (res.status === "ready") {
      setNow(new Date());
      setData(res.data);
    }
  };

  return (
    <BudgetPenaltiesView
      locale={locale}
      status={status}
      data={data}
      now={now}
      query={query}
      openId={openId}
      drafts={drafts}
      busyId={busyId}
      errorKeys={errorKeys}
      onRetry={() => void load()}
      onFilter={(filter: FaultFilter) => pick({ status: filter, week: null })}
      onWeek={(week) => {
        pick({ status: "all", week });
        document
          .querySelector("[data-pen-faults]")
          ?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }}
      onToggle={(id) => setOpenId((prev) => (prev === id ? null : id))}
      onReason={(id, reason) => patch(id, { reason })}
      onKind={(id, kind: EvidenceKind | null) => patch(id, { kind, files: [] })}
      onFiles={(id, files) => void onFiles(id, files)}
      onRemoveFile={(id, fileId) =>
        patch(id, { files: draftOf(id).files.filter((f) => f.id !== fileId) })
      }
      onSend={(id) => void onSend(id)}
    />
  );
}
