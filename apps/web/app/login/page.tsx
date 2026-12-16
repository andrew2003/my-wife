import { SignInPage } from "../../components/sign-in-page";
import { artDirectory } from "../../lib/art";
import { translate } from "../../lib/i18n";
import { getRequestContext, getRequestLocale } from "../../lib/request-context";
import { signInErrorKey } from "../../lib/sign-in";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  return { title: translate(await getRequestLocale(), "signin.page_title") };
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string | string[] }>;
}) {
  const { error } = await searchParams;
  const { locale, appearance, signInUnavailable } = await getRequestContext();
  return (
    <SignInPage
      locale={locale}
      mode={appearance.mode}
      artAvailable={artDirectory(process.env) !== null}
      errorKey={signInErrorKey(error, signInUnavailable)}
    />
  );
}
