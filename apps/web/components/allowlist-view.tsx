import { chipState, type AllowlistState } from "../lib/allowlist";
import { translate, type Locale } from "../lib/i18n";
import { formatMemoryDate } from "../lib/memory";
import { ScreenState, stateKeys } from "./screen-state";
import { Button, LockedRow, ScrollArea } from "./ui";

const ADMIN_STATE_KEYS = stateKeys("admin");

/** Starting again at the identity provider makes a fresh session. */
const SIGN_IN_URL = "/api/auth/google";

export interface AllowlistActions {
  onRefresh: () => void;
  onDraft: (text: string) => void;
  onAdd: () => void;
  /** Opens a locked row, or locks the open one. */
  onToggle: (email: string) => void;
  onRemove: (email: string) => void;
  /** Runs the failed write again. */
  onRetry: () => void;
}

export interface AllowlistViewProps {
  locale: Locale;
  state: AllowlistState;
  /** The signed-in admin's address; its row cannot be changed. */
  ownEmail: string;
  timeZone: string;
  actions: AllowlistActions;
}

/** The sign-in allowlist card: add form, then every address on a locked row. */
export function AllowlistView({ locale, state, ownEmail, timeZone, actions }: AllowlistViewProps) {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const { status, entries, alert, busy } = state;
  if (status === "loading")
    return <ScreenState locale={locale} kind="loading" keys={ADMIN_STATE_KEYS} height="16rem" />;
  if (status === "error")
    return (
      <ScreenState
        locale={locale}
        kind="error"
        keys={ADMIN_STATE_KEYS}
        onRetry={actions.onRefresh}
      />
    );
  if (status === "forbidden")
    return (
      <section className="settings-card">
        <p role="alert" className="settings-note">
          {t("admin.forbidden")}
        </p>
      </section>
    );
  if (status === "stale")
    return (
      <section className="settings-card" aria-labelledby="allowlist-stale">
        <h2 id="allowlist-stale" className="settings-card-title">
          {t("admin.stale.title")}
        </h2>
        <p className="settings-note">{t("admin.stale.note")}</p>
        <a className="mw-button mw-button-primary allow-sign-in" href={SIGN_IN_URL}>
          {t("admin.stale.action")}
        </a>
      </section>
    );
  const own = ownEmail.toLowerCase();
  return (
    <section className="settings-card" aria-labelledby="allowlist-title">
      <h2 id="allowlist-title" className="settings-card-title">
        {t("admin.section.allowlist")}
      </h2>
      <p className="settings-note">{t("admin.allowlist.note")}</p>
      {alert ? (
        <p role="alert" className="settings-alert">
          <span>
            {t(
              alert.code === "already"
                ? "admin.allowlist.already"
                : `admin.allowlist.error.${alert.code}`,
            )}
          </span>
          {alert.code === "failed" ? (
            <button type="button" className="settings-alert-retry" onClick={actions.onRetry}>
              {t("admin.retry")}
            </button>
          ) : null}
        </p>
      ) : null}
      <form
        className="allow-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          actions.onAdd();
        }}
      >
        <label className="settings-field allow-field">
          {t("admin.allowlist.email")}
          <input
            type="email"
            autoComplete="off"
            className="settings-input"
            value={state.draft}
            onChange={(e) => actions.onDraft(e.target.value)}
          />
        </label>
        <Button
          type="submit"
          variant="primary"
          className="allow-add"
          loading={busy?.kind === "add"}
          disabled={busy !== null}
        >
          {t("admin.allowlist.add")}
        </Button>
      </form>
      <ScrollArea label={t("admin.allowlist.list_label")} maxHeight="420px" className="cmd-list">
        {entries.map((entry) => {
          const isOwn = entry.email.toLowerCase() === own;
          const locked = state.open !== entry.email;
          const details = (
            <>
              <span className="allow-email">{entry.email}</span>
              {isOwn ? <span className="cmd-chip">{t("admin.allowlist.you")}</span> : null}
              <span className="cmd-chip">
                {t(`admin.allowlist.state.${chipState(entry.state)}`)}
              </span>
              <span className="allow-date">
                {t("admin.allowlist.added", { date: formatMemoryDate(entry.addedAt, timeZone) })}
              </span>
            </>
          );
          if (isOwn)
            return (
              <div key={entry.email} className="allow-row cmd-row">
                {details}
              </div>
            );
          return (
            <LockedRow
              key={entry.email}
              className="allow-row cmd-row"
              locked={locked}
              disabled={busy !== null}
              deleteLoading={busy?.kind === "remove" && busy.email === entry.email}
              editLabel={t("memory.row.edit")}
              lockLabel={t("memory.row.lock")}
              deleteLabel={t("admin.allowlist.remove")}
              onToggle={() => actions.onToggle(entry.email)}
              onDelete={() => actions.onRemove(entry.email)}
            >
              {details}
              {locked ? null : (
                <span className="allow-remove-note">{t("admin.allowlist.remove_note")}</span>
              )}
            </LockedRow>
          );
        })}
        {entries.length === 0 ? (
          <span className="cmd-empty">{t("admin.allowlist.empty")}</span>
        ) : null}
      </ScrollArea>
    </section>
  );
}
