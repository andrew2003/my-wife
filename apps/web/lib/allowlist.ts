import {
  AddAllowlistEntryRequestSchema,
  AddAllowlistEntryResponseSchema,
  ListAllowlistResponseSchema,
  RemoveAllowlistEntryResponseSchema,
  type AllowlistEntrySchema,
} from "@my-wife/contracts";
import type { z } from "zod";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type AllowlistEntry = z.infer<typeof AllowlistEntrySchema>;

export type AdminSection = "allowlist" | "system";
export const ADMIN_SECTIONS: readonly AdminSection[] = ["allowlist", "system"];
export const parseAdminSection = (value: string | undefined): AdminSection =>
  value === "system" ? "system" : "allowlist";

/** Refusal codes of identity that have their own sentence; anything else is `failed`. */
const REFUSALS = [
  "invalid_email",
  "user_limit_reached",
  "first_admin_protected",
  "allowlist_entry_not_found",
] as const;
export type Refusal = (typeof REFUSALS)[number] | "failed";

export type AllowlistWrite = { kind: "add" | "remove"; email: string };

export type AllowlistAlert =
  { code: Exclude<Refusal, "failed"> | "already" } | { code: "failed"; retry: AllowlistWrite };

type Denied = { outcome: "stale" } | { outcome: "forbidden" };
export type WriteResult =
  | { outcome: "added" | "listed"; entry: AllowlistEntry }
  | { outcome: "removed" }
  | { outcome: "refused"; alert: Refusal }
  | Denied;

export type LoadResult =
  | { status: "ready"; entries: AllowlistEntry[] }
  | { status: "stale" }
  | { status: "forbidden" }
  | { status: "error" };

export type AllowlistStatus = "loading" | LoadResult["status"];

export interface AllowlistState {
  status: AllowlistStatus;
  entries: AllowlistEntry[];
  draft: string;
  /** The address of the open row; one row is open at a time. */
  open: string | null;
  alert: AllowlistAlert | null;
  /** The write in flight. */
  busy: AllowlistWrite | null;
}

export const initialAllowlistState: AllowlistState = {
  status: "loading",
  entries: [],
  draft: "",
  open: null,
  alert: null,
  busy: null,
};

export type ChipState = "none" | "onboarding" | "active" | "suspended" | "closed";

export function chipState(state: AllowlistEntry["state"]): ChipState {
  if (state === null) return "none";
  if (state === "allowed") return "onboarding";
  return state === "closing" ? "closed" : state;
}

/** Newest first, then by address. */
export const sortEntries = (entries: readonly AllowlistEntry[]): AllowlistEntry[] =>
  [...entries].sort(
    (a, b) => b.addedAt.localeCompare(a.addedAt) || a.email.localeCompare(b.email, "en"),
  );

async function request<T extends z.ZodTypeAny>(
  doFetch: FetchLike,
  url: string,
  init: RequestInit,
  schema: T,
): Promise<{ status: number; body: z.infer<T> | null }> {
  try {
    const res = await doFetch(url, init);
    const parsed = schema.safeParse(await res.json());
    return { status: res.status, body: parsed.success ? parsed.data : null };
  } catch {
    return { status: 0, body: null };
  }
}

/** What a refused call means; the code decides, because 401 and 403 each have several. */
function refused(code: string | undefined): { outcome: "refused"; alert: Refusal } | Denied {
  if (code === "gateway.fresh_session_required") return { outcome: "stale" };
  if (code === "gateway.forbidden") return { outcome: "forbidden" };
  const alert = REFUSALS.find((known) => code === `identity.${known}`);
  return { outcome: "refused", alert: alert ?? "failed" };
}

const codeOf = (body: { ok: boolean; error?: { code: string } } | null) =>
  body && !body.ok ? body.error?.code : undefined;

const ROUTE = "/api/admin/allowlist";

export async function loadAllowlist(doFetch: FetchLike = fetch): Promise<LoadResult> {
  const { body } = await request(
    doFetch,
    ROUTE,
    { cache: "no-store" },
    ListAllowlistResponseSchema,
  );
  if (body?.ok) return { status: "ready", entries: sortEntries(body.data.entries) };
  const { outcome } = refused(codeOf(body));
  return { status: outcome === "refused" ? "error" : outcome };
}

/** Checks the trimmed address first, so an invalid one never leaves the page. */
export async function addAddress(value: string, doFetch: FetchLike = fetch): Promise<WriteResult> {
  const input = AddAllowlistEntryRequestSchema.safeParse({ email: value.trim() });
  if (!input.success) return { outcome: "refused", alert: "invalid_email" };
  const { status, body } = await request(
    doFetch,
    ROUTE,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input.data),
    },
    AddAllowlistEntryResponseSchema,
  );
  if (body?.ok) return { outcome: status === 201 ? "added" : "listed", entry: body.data.entry };
  return refused(codeOf(body));
}

export async function removeAddress(
  email: string,
  doFetch: FetchLike = fetch,
): Promise<WriteResult> {
  const { body } = await request(
    doFetch,
    `${ROUTE}/${encodeURIComponent(email)}`,
    { method: "DELETE" },
    RemoveAllowlistEntryResponseSchema,
  );
  if (body?.ok) return { outcome: "removed" };
  return refused(codeOf(body));
}

export const beginWrite = (state: AllowlistState, write: AllowlistWrite): AllowlistState => ({
  ...state,
  busy: write,
  alert: null,
});

/** The screen after a write: the list changes only when the server said so. */
export function afterWrite(
  state: AllowlistState,
  write: AllowlistWrite,
  result: WriteResult,
): AllowlistState {
  const next = { ...state, busy: null };
  switch (result.outcome) {
    case "added":
      return {
        ...next,
        draft: "",
        entries: sortEntries([
          result.entry,
          ...state.entries.filter((e) => e.email !== result.entry.email),
        ]),
      };
    case "listed":
      return { ...next, alert: { code: "already" } };
    case "removed":
      return { ...next, open: null, entries: state.entries.filter((e) => e.email !== write.email) };
    case "refused":
      return {
        ...next,
        alert:
          result.alert === "failed" ? { code: "failed", retry: write } : { code: result.alert },
      };
    default:
      return { ...next, status: result.outcome };
  }
}
