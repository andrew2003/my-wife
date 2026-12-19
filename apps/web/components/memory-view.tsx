import type { Memory } from "@my-wife/contracts";
import { formatMemoryDate, isValidationCode } from "../lib/memory";
import { translate, type Locale } from "../lib/i18n";
import { ScreenState, stateKeys } from "./screen-state";
import { LockedRow, ScrollArea } from "./ui";

const MEMORY_STATE_KEYS = stateKeys("memory");

export type MemoryStatus = "loading" | "ready" | "error";

/** Refusal codes that have their own sentence; anything else shows the general one. */
const ALERT_CODES = [
  "memory_blank",
  "memory_too_long",
  "memory_duplicate",
  "memory_not_found",
] as const;

export interface MemoryActions {
  onRefresh: () => void;
  /** Opens a locked row for editing. */
  onEdit: (memory: Memory) => void;
  onDraft: (id: string, text: string) => void;
  /** Saves the open row and locks it again. */
  onLock: (memory: Memory) => void;
  onDelete: (memory: Memory) => void;
  /** Runs the failed write again. */
  onRetry: () => void;
}

export interface MemoryViewProps {
  locale: Locale;
  status: MemoryStatus;
  /** Confirmed facts, newest first. */
  memories: Memory[];
  maxFactLength: number;
  timeZone: string;
  /** The draft text of every open row, by id; a row that is absent is locked. */
  open: Readonly<Record<string, string>>;
  /** The refusal code (or `failed`) of the last write that did not go through. */
  alert: string | null;
  /** The id of the row being written. */
  busy: string | null;
  actions: MemoryActions;
}

/** The memory section of Settings: the confirmed facts, each on a locked row. */
export function MemoryView(props: MemoryViewProps) {
  const { locale, status, memories, open, alert, busy, actions } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  if (status === "loading")
    return <ScreenState locale={locale} kind="loading" keys={MEMORY_STATE_KEYS} height="16rem" />;
  if (status === "error")
    return (
      <ScreenState
        locale={locale}
        kind="error"
        keys={MEMORY_STATE_KEYS}
        onRetry={actions.onRefresh}
      />
    );
  return (
    <section className="settings-card" aria-labelledby="memory-title">
      <div className="settings-card-head">
        <h2 id="memory-title" className="settings-card-title">
          {t("memory.title")}
        </h2>
        <span className="settings-note">{t("memory.hint")}</span>
      </div>
      {alert !== null ? (
        <p role="alert" className="settings-alert">
          <span>
            {t(
              (ALERT_CODES as readonly string[]).includes(alert)
                ? `memory.error.${alert}`
                : "memory.error.failed",
            )}
          </span>
          {isValidationCode(alert) ? null : (
            <button type="button" className="settings-alert-retry" onClick={actions.onRetry}>
              {t("memory.retry")}
            </button>
          )}
        </p>
      ) : null}
      <ScrollArea label={t("memory.list_label")} maxHeight="420px" className="cmd-list">
        {memories.map((memory) => {
          const draft = open[memory.id];
          const locked = draft === undefined;
          return (
            <LockedRow
              key={memory.id}
              className="cmd-row memory-row"
              locked={locked}
              editLabel={t("memory.row.edit")}
              lockLabel={t("memory.row.lock")}
              deleteLabel={t("memory.row.delete")}
              onToggle={() => (locked ? actions.onEdit(memory) : actions.onLock(memory))}
              onDelete={() => actions.onDelete(memory)}
            >
              <input
                type="text"
                className="mw-in settings-input memory-fact"
                aria-label={t("memory.row.fact")}
                maxLength={props.maxFactLength}
                disabled={locked || busy === memory.id}
                value={locked ? memory.fact : draft}
                onChange={(e) => actions.onDraft(memory.id, e.target.value)}
              />
              <span className="cmd-chip">{t(`memory.source.${memory.source}`)}</span>
              <span className="memory-date">
                {formatMemoryDate(memory.createdAt, props.timeZone)}
              </span>
            </LockedRow>
          );
        })}
        {memories.length === 0 ? <span className="cmd-empty">{t("memory.empty")}</span> : null}
      </ScrollArea>
    </section>
  );
}
