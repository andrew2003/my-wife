import { artDirectory } from "../../lib/art";
import { InboxScreen } from "../../components/inbox-screen";
import { getRequestContext } from "../../lib/request-context";

export const dynamic = "force-dynamic";

/** Messages: the chat with the bot (`Inbox` artboard). */
export default async function InboxPage() {
  const { locale, appearance } = await getRequestContext();
  return (
    <InboxScreen
      locale={locale}
      artAvailable={artDirectory(process.env) !== null}
      mode={appearance.mode}
    />
  );
}
