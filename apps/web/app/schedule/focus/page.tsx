import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** The focus session screen lives at `/monitor` until it moves to this path. */
export default function FocusPage() {
  redirect("/monitor");
}
