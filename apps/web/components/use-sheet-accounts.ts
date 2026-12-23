"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CycleKey, Message, SheetData, SheetTab, WriteOutcome } from "../lib/budget-sheet";
import {
  accountProblem,
  awaitsFunding,
  awaitsMail,
  createLatestReader,
  deleteAccount,
  editAccount,
  fieldErrorKey,
  fieldsOf,
  loadAccountData,
  NEW_FIELDS,
  nextLoaded,
  rereadsSheet,
  saveAccount,
  testAccount,
  unsaved,
  type AccountData,
  type AccountField,
  type AccountFields,
  type Loaded,
} from "../lib/budget-sheet-accounts";
import { translate, type Locale } from "../lib/i18n";
import type { AccountDraftCard } from "./budget-sheet-accounts-view";

/** Seconds between reads while a test mail or a transfer receipt is awaited. */
const POLL_SECONDS = 15;

type Edits = Record<string, Partial<AccountFields>>;

/**
 * The accounts and transfer rows of the viewed cycle, and what the user typed that budget does
 * not hold yet. Writes go through the sheet's queue, which reads the sheet again after each.
 */
export function useSheetAccounts(deps: {
  locale: Locale;
  cycle: CycleKey;
  tab: SheetTab;
  sheet: SheetData | null;
  /** Reads the sheet again; in the background it changes nothing until the state does. */
  reread: (cycle: CycleKey, background: boolean) => Promise<void>;
  /** Whether `sheet` came from such a read. */
  background: boolean;
  write: (field: string, send: () => Promise<WriteOutcome>) => unknown;
  openRows: ReadonlySet<string>;
  setOpenRows: (update: (prev: ReadonlySet<string>) => ReadonlySet<string>) => void;
  setErrorKey: (key: string | null) => void;
  setNote: (note: Message) => void;
}) {
  const { locale, cycle, tab, sheet, setErrorKey } = deps;
  const active = tab === "accounts" || tab === "transfers";
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [, setVersion] = useState(0);
  const redraw = () => setVersion((v) => v + 1);
  // Refs, so that a queued write sends what is typed when it runs.
  const edits = useRef<Edits>({});
  const drafts = useRef<AccountDraftCard[]>([]);
  const data = useRef<AccountData | null>(null);
  /** Draft cards budget has stored since, by their key. */
  const created = useRef<Record<string, string>>({});
  /** Cards whose last write budget refused. */
  const refused = useRef(new Set<string>());
  const added = useRef(0);
  /** The values of the cards whose write is under way. */
  const sending = useRef<Record<string, AccountFields>>({});
  const latest = useRef(deps);
  latest.current = deps;

  const [reader] = useState(() =>
    createLatestReader(
      ({ which }: { which: CycleKey; poll: boolean }) => loadAccountData(which),
      ({ which, poll }, next: AccountData | null) => {
        const read = next?.settings.find(
          (s) =>
            s.testState === "read" &&
            data.current?.settings.some(
              (o) => o.bankAccountId === s.bankAccountId && o.testState === "waiting",
            ),
        );
        const name = next?.accounts.find((a) => a.id === read?.bankAccountId)?.name;
        if (name) {
          latest.current.setNote({ key: "budget.sheet.accounts.note.test_read", params: { name } });
        }
        if (next) data.current = next;
        setLoaded((prev) => nextLoaded(prev, which, next, poll));
      },
    ),
  );
  const reload = useCallback(
    (poll = false) => reader.read({ which: cycle, poll }),
    [reader, cycle],
  );

  // The sheet is read first: a next cycle without its draft has no transfers to read.
  useEffect(() => {
    // A background read of the sheet must not cost the rows on screen when this one fails.
    if (active && sheet) void reload(latest.current.background);
  }, [active, reload, sheet]);

  const current = loaded?.cycle === cycle ? loaded.data : null;
  const waiting = current ? awaitsMail(current.settings, current.accounts) : false;
  const transfers = tab === "transfers" && sheet && current;
  const funding = transfers ? awaitsFunding(sheet.cycle, current.funding) : false;
  const opening = transfers ? rereadsSheet(sheet.cycle, current.funding) : false;
  const polling = waiting || funding || opening;
  useEffect(() => {
    if (!active || !polling) return;
    // A poll never takes over from a read under way, such as the one after a write.
    const timer = setInterval(() => {
      if (reader.busy()) return;
      if (opening) void latest.current.reread(cycle, true);
      void reload(true);
    }, POLL_SECONDS * 1000);
    return () => clearInterval(timer);
  }, [active, polling, opening, cycle, reader, reload]);

  const storedOf = (id: string) => data.current?.accounts.find((a) => a.id === id);
  const draftOf = (key: string) => drafts.current.find((d) => d.key === key);
  const resolve = (key: string) => created.current[key] ?? key;

  /** The values of a card as the user sees them. */
  const shownFields = (key: string): AccountFields | null => {
    const draft = draftOf(key);
    if (draft) return draft.fields;
    const stored = storedOf(key);
    return stored ? { ...fieldsOf(stored), ...edits.current[key] } : null;
  };

  const dropDraft = (key: string) => {
    drafts.current = drafts.current.filter((d) => d.key !== key);
  };
  const rename = (from: string, to: string) =>
    deps.setOpenRows((prev) => {
      const next = new Set(prev);
      if (next.delete(from)) next.add(to);
      return next;
    });

  const save = (cardKey: string) =>
    deps.write(cardKey, async () => {
      const key = resolve(cardKey);
      const draft = draftOf(key);
      const fields = shownFields(key);
      const stored = storedOf(key);
      const nothing = { note: null, errorKey: null, idle: true };
      if (!fields || (!draft && !edits.current[key]) || accountProblem(stored, fields)) {
        return nothing;
      }
      sending.current[key] = fields;
      let result;
      try {
        result = await saveAccount(stored, fields);
        await reload();
      } finally {
        delete sending.current[key];
      }
      if (!result.stored) {
        refused.current.add(key);
        return { note: null, errorKey: result.errorKey };
      }
      const id = result.accountId!;
      refused.current.delete(key);
      // What was typed while the write ran stays, and goes out with the next one.
      const rest = unsaved(draft ? draftOf(key)?.fields : edits.current[key], fields);
      delete edits.current[key];
      if (rest) edits.current[id] = rest;
      if (draft) {
        dropDraft(key);
        created.current[key] = id;
        rename(key, id);
      }
      redraw();
      return { note: null, errorKey: result.errorKey };
    });

  const onField = (cardKey: string, field: AccountField, value: string) => {
    const key = resolve(cardKey);
    const stored = storedOf(key);
    const draft = draftOf(key);
    if (draft) {
      draft.fields = { ...draft.fields, [field]: value };
    } else if (stored) {
      const next = editAccount(
        edits.current[key],
        fieldsOf(stored),
        sending.current[key],
        field,
        value,
      );
      if (next) edits.current[key] = next;
      else delete edits.current[key];
    }
    refused.current.delete(key);
    redraw();
    const fields = shownFields(key);
    if (!fields) return;
    const problem = accountProblem(stored, fields);
    setErrorKey(problem === field ? fieldErrorKey(field) : null);
    if (!problem) save(key);
  };

  const onToggle = (cardKey: string) => {
    const key = resolve(cardKey);
    if (deps.openRows.has(key)) {
      const fields = shownFields(key);
      const draft = draftOf(key);
      const problem =
        fields && (draft || edits.current[key]) ? accountProblem(storedOf(key), fields) : null;
      // An unsaved card stays open and says why.
      if (problem) return setErrorKey(fieldErrorKey(problem));
      if (draft) return save(key);
      if (refused.current.has(key)) {
        delete edits.current[key];
        refused.current.delete(key);
        setErrorKey(null);
      }
    }
    deps.setOpenRows((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const onDelete = (key: string) => {
    if (draftOf(key)) {
      dropDraft(key);
      setErrorKey(null);
      redraw();
      return;
    }
    deps.write(key, async () => {
      const errorKey = await deleteAccount(key);
      if (!errorKey) delete edits.current[key];
      await reload();
      return { note: null, errorKey };
    });
  };

  const onTest = (key: string) =>
    deps.write(key, async () => {
      const fields = shownFields(key);
      const stored = storedOf(key);
      if (!fields || !stored) return { note: null, errorKey: null, idle: true };
      // A test reads what budget holds, so typed values have to be saved first.
      const problem = edits.current[key] ? accountProblem(stored, fields) : null;
      if (problem) return { note: null, errorKey: fieldErrorKey(problem) };
      // An unconfirmed account may have a stale setting in ingest, so it is saved again first.
      const setting = stored.emailNotificationsConfirmed
        ? data.current?.settings.find((x) => x.bankAccountId === key)
        : undefined;
      const errorKey = await testAccount(key, stored.mailSender, setting);
      await reload();
      return { note: null, errorKey };
    });

  const onAdd = () => {
    const key = `new-${++added.current}`;
    const name = translate(locale, "budget.sheet.accounts.new_name");
    drafts.current = [...drafts.current, { key, fields: { ...NEW_FIELDS, name } }];
    deps.setOpenRows((prev) => new Set(prev).add(key));
    redraw();
  };

  const onToggleQr = (accountId: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (!next.delete(accountId)) next.add(accountId);
      return next;
    });

  return {
    status: loaded?.cycle !== cycle ? "loading" : loaded.data ? "ready" : "error",
    data: current,
    drafts: drafts.current,
    edits: edits.current,
    hidden,
    onField,
    onToggle,
    onDelete,
    onTest,
    onAdd,
    onToggleQr,
    onRetry: () => {
      setLoaded(null);
      void reload();
    },
  } as const;
}
