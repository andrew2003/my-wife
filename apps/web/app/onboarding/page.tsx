import { redirect } from "next/navigation";
import { ArtProvider } from "../../components/art-context";
import { LocaleCookieSync } from "../../components/locale-cookie-sync";
import { OnboardingWizard } from "../../components/onboarding-wizard";
import { artDirectory } from "../../lib/art";
import { LOGIN_PATH } from "../../lib/auth-guard";
import { getRequestContext } from "../../lib/request-context";

export const dynamic = "force-dynamic";

export default async function OnboardingPage() {
  const { locale, user, appearance } = await getRequestContext();
  if (!user) redirect(LOGIN_PATH);
  const artAvailable = artDirectory(process.env) !== null;
  return (
    <ArtProvider artAvailable={artAvailable}>
      <OnboardingWizard
        locale={locale}
        email={user.email}
        mode={appearance.mode}
        artAvailable={artAvailable}
      />
      <LocaleCookieSync profileLocale={user.locale} />
    </ArtProvider>
  );
}
