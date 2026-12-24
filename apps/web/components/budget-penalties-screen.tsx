"use client";

import type { EvidenceKind } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  emptyDraft,
  loadPenaltiesScreen,
  precheckFile,
  reloadFaults,
  type AnswerDraft,
  type FaultFilter,
  type FaultQuery,
  type FileDraft,
  type PenaltiesData,
} from "../lib/budget-penalties";
import { createAnswerSender, type AnswerSendState } from "../lib/evidence-consent";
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
  const [openId, setOpenId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, AnswerDraft>>({});
  const [{ busyId, ask }, setSending] = useState<AnswerSendState>({ busyId: null, ask: null });
  const [errorKeys, setErrorKeys] = useState<Record<string, string>>({});
  const queryRef = useRef(query);
  queryRef.current = query;

  const load = useCallback(async () => {
    setStatus("loading");
    const res = await loadPenaltiesScreen(queryRef.current);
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
      setData((prev) => (prev ? { ...prev, faults: res.faults, summary: res.summary } : prev));
    } else setStatus("error");
  };

  const [sender] = useState(() =>
    createAnswerSender({
      onState: setSending,
      onError: (id, errorKey) =>
        setErrorKeys((prev) => {
          const { [id]: _removed, ...rest } = prev;
          return errorKey ? { ...rest, [id]: errorKey } : rest;
        }),
      onSent: async (id) => {
        setOpenId((prev) => (prev === id ? null : prev));
        setDrafts((prev) => {
          const { [id]: _removed, ...rest } = prev;
          return rest;
        });
        await reloadAll();
      },
    }),
  );

  const draftOf = (id: string) => drafts[id] ?? emptyDraft();
  const patch = (id: string, change: Partial<AnswerDraft>) =>
    setDrafts((prev) => ({ ...prev, [id]: { ...(prev[id] ?? emptyDraft()), ...change } }));

  const pick = (next: FaultQuery) => {
    sender.dismiss();
    setQuery(next);
    setOpenId(null);
    void refresh(next);
  };

  const onFiles = async (id: string, files: File[]) => {
    sender.dismiss();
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
    sender.dismiss();
    setDrafts((prev) => {
      const draft = prev[id] ?? emptyDraft();
      return { ...prev, [id]: { ...draft, files: [...draft.files, ...added] } };
    });
  };

  /** After a send the faults, the summary and the penalty rows are read again. */
  const reloadAll = async () => {
    const res = await loadPenaltiesScreen(queryRef.current);
    if (res.status === "ready") {
      setData(res.data);
    }
  };

  return (
    <BudgetPenaltiesView
      locale={locale}
      status={status}
      data={data}
      query={query}
      openId={openId}
      drafts={drafts}
      busyId={busyId}
      errorKeys={errorKeys}
      consentAsk={ask}
      onConsentAccept={() => void sender.allowAndSend()}
      onConsentLater={() => sender.dismiss()}
      onRetry={() => void load()}
      onFilter={(filter: FaultFilter) => pick({ status: filter, week: null })}
      onWeek={(week) => {
        pick({ status: "all", week });
        document
          .querySelector("[data-pen-faults]")
          ?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }}
      onToggle={(id) => {
        sender.dismiss();
        setOpenId((prev) => (prev === id ? null : id));
      }}
      onReason={(id, reason) => {
        sender.dismiss();
        patch(id, { reason });
      }}
      onKind={(id, kind: EvidenceKind | null) => {
        sender.dismiss();
        patch(id, { kind, files: [] });
      }}
      onFiles={(id, files) => void onFiles(id, files)}
      onRemoveFile={(id, fileId) => {
        sender.dismiss();
        patch(id, { files: draftOf(id).files.filter((f) => f.id !== fileId) });
      }}
      onSend={(id) => void sender.send(id, draftOf(id))}
    />
  );
}
