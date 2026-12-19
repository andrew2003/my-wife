import { redirect } from "next/navigation";

/** The commitment has one place: the Settings section (ADR 0023, 60-web rule 1). */
export default function ContractPage() {
  redirect("/settings?section=contract");
}
