import { HomeScreen } from "../components/home-screen";
import { artDirectory } from "../lib/art";
import { getRequestContext } from "../lib/request-context";

export default async function HomePage() {
  const { locale, appearance } = await getRequestContext();
  return (
    <main>
      <HomeScreen
        locale={locale}
        skin={appearance.skin}
        mode={appearance.mode}
        artAvailable={artDirectory(process.env) !== null}
      />
    </main>
  );
}
