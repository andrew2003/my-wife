import { TodoScreen } from "../../components/todo-screen";
import { getRequestContext } from "../../lib/request-context";

export const dynamic = "force-dynamic";

/** To handle: the open items (`Notifications` artboard). */
export default async function TodoPage() {
  const { locale, appearance } = await getRequestContext();
  return (
    <main>
      <TodoScreen locale={locale} mode={appearance.mode} />
    </main>
  );
}
