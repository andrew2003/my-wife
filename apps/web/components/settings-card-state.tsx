import { translate, type Locale } from "../lib/i18n";
import { Skeleton } from "./ui";

/** The loading or failed body of a Settings card or block that loads on its own. */
export function CardState({
  locale,
  status,
  onRetry,
}: {
  locale: Locale;
  status: "loading" | "error";
  onRetry: () => void;
}) {
  if (status === "loading")
    return <Skeleton label={translate(locale, "settings.loading")} height="6rem" />;
  return (
    <div className="settings-contract-failed">
      <span>{translate(locale, "settings.contract.row_failed")}</span>
      <button type="button" className="settings-cancel" onClick={onRetry}>
        {translate(locale, "settings.retry")}
      </button>
    </div>
  );
}
