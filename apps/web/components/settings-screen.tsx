"use client";

import { GetSettingsResponseSchema, type PersonaTerm } from "@my-wife/contracts";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { appearanceCookies } from "../lib/appearance";
import type { Locale } from "../lib/i18n";
import type { PersonaField } from "../lib/persona";
import {
  applyChange,
  cardOf,
  commitTerm,
  markSaved,
  parseLookValues,
  persistChange,
  restore,
  withTerms,
  type LookCard,
  type LookChange,
  type LookModel,
  type SettingsSection,
} from "../lib/settings-look";
import { DEFAULT_MODE, type Mode, type Skin } from "../lib/theme";
import { useArt } from "./art-context";
import { CommandsScreen } from "./commands-screen";
import { MemoryScreen } from "./memory-screen";
import { SettingsChannelsScreen } from "./settings-channels-screen";
import { SettingsCommitmentScreen } from "./settings-commitment-screen";
import { SettingsModelScreen } from "./settings-model-screen";
import { SettingsPrivacyScreen } from "./settings-privacy-screen";
import { SettingsTimeScreen } from "./settings-time-screen";
import {
  SettingsView,
  type SettingsActions,
  type SettingsStatus,
  type TermEdit,
} from "./settings-view";

async function loadValues(): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch("/api/settings", { cache: "no-store" });
    if (!res.ok) return null;
    const parsed = GetSettingsResponseSchema.safeParse(await res.json());
    return parsed.success && parsed.data.ok ? parsed.data.data.values : null;
  } catch {
    return null;
  }
}

/**
 * Settings: loads the values once, then saves every change at once with PUT /api/settings.
 * A failed save puts the saved value back and shows one alert line with a retry.
 */
export function SettingsScreen({
  locale,
  section: initialSection,
  mode = DEFAULT_MODE,
  email = "",
}: {
  locale: Locale;
  section: SettingsSection;
  mode?: Mode;
  /** The sign-in address, shown in the privacy section. */
  email?: string;
}) {
  const router = useRouter();
  const art = useArt();
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [status, setStatus] = useState<SettingsStatus>("loading");
  const [model, setModel] = useState<LookModel>(() => {
    const defaults = parseLookValues({});
    return { current: defaults, saved: defaults };
  });
  const [failed, setFailed] = useState<ReadonlySet<LookCard>>(new Set());
  const [edit, setEdit] = useState<TermEdit | null>(null);
  const retries = useRef(new Map<LookCard, LookChange>());
  const modelRef = useRef(model);
  modelRef.current = model;

  const load = useCallback(async () => {
    const values = await loadValues();
    if (values === null) {
      setStatus("error");
      return;
    }
    const look = parseLookValues(values);
    setModel({ current: look, saved: look });
    setStatus("ready");
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => setSection(initialSection), [initialSection]);

  const setFailedCard = (card: LookCard, on: boolean) =>
    setFailed((cur) => {
      const next = new Set(cur);
      if (on) next.add(card);
      else next.delete(card);
      return next;
    });

  /** Shows the change at once, writes it, and puts the saved value back if the write fails. */
  const commit = async (change: LookChange): Promise<void> => {
    const card = cardOf(change.key);
    setFailedCard(card, false);
    setModel((m) => applyChange(m, change));
    if (change.key === "appearance.skin") applySkin(change.value);
    const done = await persistChange(change);
    if (done) {
      setModel((m) => markSaved(m, change));
      return;
    }
    setModel((m) => restore(m, change.key));
    if (change.key === "appearance.skin") applySkin(modelRef.current.saved.skin);
    setFailedCard(card, true);
    retries.current.set(card, change);
  };
  /** The skin applies to the whole site at once: the page, the cookie, then a refresh. */
  const applySkin = (skin: Skin) => {
    document.documentElement.dataset.skin = skin;
    const secure = window.location.protocol === "https:";
    for (const cookie of appearanceCookies({ skin, mode }, secure)) document.cookie = cookie;
    router.refresh();
  };

  const editTerms = (field: PersonaField, next: (terms: PersonaTerm[]) => PersonaTerm[] | null) => {
    const list = modelRef.current.current.persona[field];
    const terms = next(list[locale]);
    if (terms === null) return;
    void commit({
      key: `persona.${field}`,
      value: withTerms(list, locale, terms),
    });
  };

  const actions: SettingsActions = {
    onSection: (next) => {
      setSection(next);
      setEdit(null);
      window.history.replaceState(null, "", `/settings?section=${next}`);
    },
    onRefresh: () => {
      setStatus("loading");
      void load();
    },
    onRetry: (card) => {
      const change = retries.current.get(card);
      if (change) void commit(change);
    },
    onPickSkin: (skin) => {
      if (skin !== modelRef.current.current.skin)
        void commit({ key: "appearance.skin", value: skin });
    },
    onToggleTerm: (field, index) =>
      editTerms(field, (terms) =>
        terms.map((t, i) => (i === index ? { ...t, enabled: !t.enabled } : t)),
      ),
    onRemoveTerm: (field, index) => {
      setEdit(null);
      editTerms(field, (terms) => terms.filter((_, i) => i !== index));
    },
    onStartEdit: (field, index) => {
      const terms = modelRef.current.current.persona[field][locale];
      setEdit({ field, index, draft: index < 0 ? "" : (terms[index]?.text ?? "") });
    },
    onDraft: (draft) => setEdit((e) => (e ? { ...e, draft } : e)),
    onSaveTerm: () => {
      if (!edit) return;
      const terms = modelRef.current.current.persona[edit.field][locale];
      const next = commitTerm(terms, edit.index, edit.draft);
      if (next === null) return;
      setEdit(null);
      editTerms(edit.field, () => next);
    },
    onCancelTerm: () => setEdit(null),
    onStrictnessInput: (value) =>
      setModel((m) => applyChange(m, { key: "ai.persona_strictness", value })),
    onStrictnessCommit: (value) => {
      if (value !== modelRef.current.saved.strictness)
        void commit({ key: "ai.persona_strictness", value });
    },
    onPickSet: (value) => {
      if (value !== modelRef.current.current.expressionSet)
        void commit({ key: "appearance.expression_set", value });
    },
    onPickExpression: (state, key) =>
      void commit({
        key: "appearance.expression_map",
        value: { ...modelRef.current.current.expressionMap, [state]: key },
      }),
  };

  return (
    <SettingsView
      locale={locale}
      section={section}
      status={status}
      look={model.current}
      failed={failed}
      edit={edit}
      artAvailable={art.available}
      mode={mode}
      commands={<CommandsScreen locale={locale} />}
      memory={<MemoryScreen locale={locale} />}
      time={<SettingsTimeScreen locale={locale} />}
      contract={<SettingsCommitmentScreen locale={locale} />}
      model={<SettingsModelScreen locale={locale} />}
      channels={<SettingsChannelsScreen locale={locale} />}
      privacy={<SettingsPrivacyScreen locale={locale} email={email} />}
      actions={actions}
    />
  );
}
