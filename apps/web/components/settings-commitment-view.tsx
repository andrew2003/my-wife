import { translate, type Locale } from "../lib/i18n";
import { commitmentModel, type CommitmentData } from "../lib/settings-commitment";
import { ScreenState, stateKeys } from "./screen-state";
import { ScrollArea } from "./ui";

const STATE_KEYS = stateKeys("settings");

/** The commitment card: a read-only list whose rows link to the screens that edit them. */
export function SettingsCommitmentView({
  locale,
  status,
  data,
  onRefresh,
}: {
  locale: Locale;
  status: "loading" | "ready" | "error";
  data: CommitmentData | null;
  onRefresh: () => void;
}) {
  const t = (key: string) => translate(locale, key);
  if (status === "loading")
    return <ScreenState locale={locale} kind="loading" keys={STATE_KEYS} height="16rem" />;
  if (status === "error" || !data)
    return <ScreenState locale={locale} kind="error" keys={STATE_KEYS} onRetry={onRefresh} />;

  const model = commitmentModel(data, locale);
  return (
    <section className="settings-card settings-card-even" aria-labelledby="settings-contract-title">
      <div className="settings-contract-head">
        <h2 id="settings-contract-title" className="settings-card-title">
          {model.title}
        </h2>
        {model.chip ? (
          <span className="settings-chip" data-tone={model.chip.tone}>
            {model.chip.text}
          </span>
        ) : null}
      </div>
      {model.empty ? (
        <p className="settings-note">{t("settings.contract.no_cycle")}</p>
      ) : (
        <>
          <p className="settings-note">{t("settings.contract.help")}</p>
          <ScrollArea
            label={t("settings.contract.list_label")}
            maxHeight="470px"
            className="settings-contract-list"
          >
            {model.rows.map((row) => (
              <div key={row.id} className="settings-contract-row">
                <span className="settings-contract-text">
                  <span className="settings-contract-label">{row.label}</span>
                  {row.text === null ? (
                    <span className="settings-contract-failed">
                      {t("settings.contract.row_failed")}{" "}
                      {/* A link, not a button: the card itself stays read-only. */}
                      <a
                        href="/settings?section=contract"
                        onClick={(e) => {
                          e.preventDefault();
                          onRefresh();
                        }}
                      >
                        {t("settings.retry")}
                      </a>
                    </span>
                  ) : (
                    <span className="settings-contract-value">{row.text}</span>
                  )}
                </span>
                <a href={row.href} className="settings-contract-link">
                  {row.cta}
                </a>
              </div>
            ))}
          </ScrollArea>
        </>
      )}
    </section>
  );
}
