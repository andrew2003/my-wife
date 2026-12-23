import { forbidden } from "next/navigation";
import { AdminScreen } from "../../components/admin-screen";
import { AdminSectionsView } from "../../components/admin-sections";
import { AllowlistScreen } from "../../components/allowlist-screen";
import { parseAdminSection } from "../../lib/allowlist";
import { guardRedirect } from "../../lib/auth-guard";
import { getRequestContext } from "../../lib/request-context";

export const dynamic = "force-dynamic";

/** `/admin`, for administrators only; `?section=system` opens the other admin blocks. */
export default async function AdminPage({
  searchParams,
}: {
  searchParams: Promise<{ section?: string | string[] }>;
}) {
  const { locale, user, path } = await getRequestContext();
  // A visitor the layout sends elsewhere (sign-in, setup) is redirected, not refused.
  if (user && user.role !== "admin" && guardRedirect(path, user) === null) forbidden();
  const raw = (await searchParams).section;
  const section = parseAdminSection(Array.isArray(raw) ? raw[0] : raw);
  return (
    <AdminSectionsView locale={locale} section={section}>
      {section === "system" ? (
        <AdminScreen locale={locale} />
      ) : (
        <AllowlistScreen locale={locale} ownEmail={user?.email ?? ""} />
      )}
    </AdminSectionsView>
  );
}
