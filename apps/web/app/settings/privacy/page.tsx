import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The page moved into the Settings section menu (MW-291). */
export default function Redirect() {
  redirect("/settings?section=privacy");
}
