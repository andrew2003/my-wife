"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  addAddress,
  afterWrite,
  beginWrite,
  initialAllowlistState,
  loadAllowlist,
  removeAddress,
  type AllowlistState,
  type AllowlistWrite,
} from "../lib/allowlist";
import { loadTimeZone } from "../lib/budget-overview";
import type { Locale } from "../lib/i18n";
import { AllowlistView, type AllowlistActions } from "./allowlist-view";

/** Loads the sign-in allowlist and runs one change at a time. */
export function AllowlistScreen({ locale, ownEmail }: { locale: Locale; ownEmail: string }) {
  const [state, setState] = useState<AllowlistState>(initialAllowlistState);
  const [timeZone, setTimeZone] = useState("UTC");
  const writing = useRef(false);

  const load = useCallback(async () => {
    const [res, zone] = await Promise.all([loadAllowlist(), loadTimeZone()]);
    setTimeZone(zone);
    setState((cur) => ({
      ...cur,
      status: res.status,
      entries: res.status === "ready" ? res.entries : [],
    }));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const write = async (change: AllowlistWrite) => {
    if (writing.current) return;
    writing.current = true;
    setState((cur) => beginWrite(cur, change));
    const run = change.kind === "add" ? addAddress : removeAddress;
    const result = await run(change.email);
    setState((cur) => afterWrite(cur, change, result));
    writing.current = false;
    // Someone else removed the address: show what the server has now.
    if (result.outcome === "refused" && result.alert === "allowlist_entry_not_found") await load();
  };

  const actions: AllowlistActions = {
    onRefresh: () => {
      setState(initialAllowlistState);
      void load();
    },
    onDraft: (draft) => setState((cur) => ({ ...cur, draft })),
    onAdd: () => void write({ kind: "add", email: state.draft }),
    onToggle: (email) =>
      setState((cur) => ({ ...cur, alert: null, open: cur.open === email ? null : email })),
    onRemove: (email) => void write({ kind: "remove", email }),
    onRetry: () => {
      if (state.alert?.code === "failed") void write(state.alert.retry);
    },
  };

  return (
    <AllowlistView
      locale={locale}
      state={state}
      ownEmail={ownEmail}
      timeZone={timeZone}
      actions={actions}
    />
  );
}
