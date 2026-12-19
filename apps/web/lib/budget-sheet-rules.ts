import {
  AccountUnconfirmedDetailsSchema,
  PenaltyPreviewResponseSchema,
  RuleTermsResponseSchema,
  SignContractResponseSchema,
  type PenaltyPreview,
  type RuleTerms,
  type RuleTermsView,
  type SignContractRequestSchema,
  type UpdateRuleTermRequest,
} from "@my-wife/contracts";
import { z } from "zod";
import type { CategoryLine, CycleKey, Message } from "./budget-sheet";
import { formatVnd } from "./money-input";

/** The rewards and penalties tab and the signing box of the budget sheet (MW-283). */

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type UnlockKind = NonNullable<RuleTerms["unlock"]>["kind"];

/** The fault points the calculator starts with: a sample to try, not a setting (L-16 c). */
export const DEFAULT_TRY_POINTS = 7;

const P = "budget.sheet.rules";

async function body(doFetch: FetchLike, url: string, init?: RequestInit): Promise<unknown> {
  try {
    const res = await doFetch(url, { cache: "no-store", ...init });
    return await res.json();
  } catch {
    return null;
  }
}

const send = (method: "PUT" | "POST", value: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(value),
});

export async function loadRuleTerms(
  cycle: CycleKey,
  doFetch: FetchLike = fetch,
): Promise<RuleTermsView | null> {
  const parsed = RuleTermsResponseSchema.safeParse(
    await body(doFetch, `/api/settings/rule-terms?cycle=${cycle}`),
  );
  return parsed.success && parsed.data.ok ? parsed.data.data : null;
}

/** What a week with `points` fault points would cost; the rules service calculates it. */
export async function loadPreview(
  points: number,
  cycle: CycleKey,
  doFetch: FetchLike = fetch,
): Promise<PenaltyPreview | null> {
  const parsed = PenaltyPreviewResponseSchema.safeParse(
    await body(doFetch, `/api/penalties/preview?points=${points}&cycle=${cycle}`),
  );
  return parsed.success && parsed.data.ok ? parsed.data.data : null;
}

const WRITE_ERRORS: Record<string, string> = {
  "identity.invalid_setting": "invalid",
  "identity.signed_cycle_locked": "signed",
  "identity.no_next_draft": "no_next_draft",
};

/** Writes one term of the next cycle. */
export async function writeRuleTerm(
  request: UpdateRuleTermRequest,
  doFetch: FetchLike = fetch,
): Promise<{ ok: true; view: RuleTermsView } | { ok: false; errorKey: string }> {
  const parsed = RuleTermsResponseSchema.safeParse(
    await body(doFetch, "/api/settings/rule-terms", send("PUT", request)),
  );
  if (parsed.success && parsed.data.ok) return { ok: true, view: parsed.data.data };
  const code = parsed.success && !parsed.data.ok ? parsed.data.error.code : "";
  return { ok: false, errorKey: `${P}.error.${WRITE_ERRORS[code] ?? "save"}` };
}

export type SignRefusal =
  | { status: "plan_invalid" }
  | { status: "unconfirmed"; accountIds: string[] }
  | { status: "failed" };
export type SignOutcome = { status: "signed" } | SignRefusal;

const Unconfirmed = z.object({
  error: z.object({
    code: z.literal("budget.account_unconfirmed"),
    details: AccountUnconfirmedDetailsSchema,
  }),
});

/** A refused signature stays on screen while its cycle does, whichever tab is shown. */
export const keptRefusal = (
  refusal: SignRefusal | null,
  from: CycleKey,
  to: CycleKey,
): SignRefusal | null => (from === to ? refusal : null);

export async function signCycle(cycleId: string, doFetch: FetchLike = fetch): Promise<SignOutcome> {
  const request: z.infer<typeof SignContractRequestSchema> = { cycleId };
  const answer = await body(doFetch, "/api/contracts/sign", send("POST", request));
  const parsed = SignContractResponseSchema.safeParse(answer);
  if (parsed.success && parsed.data.ok) return { status: "signed" };
  const unconfirmed = Unconfirmed.safeParse(answer);
  if (unconfirmed.success) {
    return { status: "unconfirmed", accountIds: unconfirmed.data.error.details.accountIds };
  }
  const code = parsed.success && !parsed.data.ok ? parsed.data.error.code : "";
  return { status: code === "budget.plan_invalid" ? "plan_invalid" : "failed" };
}

/**
 * The Want categories in deduction order. A signed cycle deducts from its signed list only; while
 * the next cycle is open, a Want category the list does not name follows it, as on the artboard.
 */
export function wantRows(
  terms: RuleTerms,
  categories: CategoryLine[],
  signed: boolean,
): CategoryLine[] {
  const wants = categories.filter((c) => c.priority === "want");
  const listed = terms.deductionOrder.flatMap((id) => wants.filter((c) => c.id === id));
  return signed ? listed : [...listed, ...wants.filter((c) => !listed.includes(c))];
}

/** One edit of the tab, turned into a write with the terms stored when it is sent. */
export type RuleChange =
  | { kind: "tier"; index: number; key: "points" | "amountVnd"; value: number }
  | { kind: "move"; index: number; delta: -1 | 1 }
  | { kind: "term"; request: UpdateRuleTermRequest };

export function ruleRequest(
  change: RuleChange,
  terms: RuleTerms,
  categories: CategoryLine[],
): UpdateRuleTermRequest | null {
  if (change.kind === "term") return change.request;
  if (change.kind === "tier") {
    const value = terms.tiers.map((tier, i) =>
      i === change.index ? { ...tier, [change.key]: change.value } : tier,
    );
    return { term: "tiers", value };
  }
  const ids = wantRows(terms, categories, false).map((c) => c.id);
  const to = change.index + change.delta;
  const moved = ids[change.index];
  const other = ids[to];
  if (moved === undefined || other === undefined) return null;
  ids[change.index] = other;
  ids[to] = moved;
  return { term: "deductionOrder", value: ids };
}

/** The result of the calculator, in the sentences of the artboard. */
export function previewMessages(
  preview: PenaltyPreview,
  points: number,
  weeklyCapVnd: number,
  categoryName: string | null,
): Message[] {
  if (preview.tierPoints === null) return [{ key: `${P}.try.none`, params: { points } }];
  const messages: Message[] = [
    {
      key: `${P}.try.reached`,
      params: { points, tier: preview.tierPoints, amount: formatVnd(preview.penaltyVnd) },
    },
    preview.carriedVnd > 0
      ? {
          key: `${P}.try.over_cap`,
          params: {
            cap: formatVnd(weeklyCapVnd),
            paid: formatVnd(preview.paidVnd),
            carried: formatVnd(preview.carriedVnd),
          },
        }
      : { key: `${P}.try.under_cap`, params: { paid: formatVnd(preview.paidVnd) } },
  ];
  if (categoryName !== null) {
    messages.push({ key: `${P}.try.category`, params: { category: categoryName } });
  }
  return messages;
}
