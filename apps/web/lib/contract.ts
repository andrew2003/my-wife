import {
  BudgetOverviewResponseSchema,
  CompleteOnboardingStepResponseSchema,
  FinishSetupResponseSchema,
  SetupProgressResponseSchema,
  SignContractResponseSchema,
  type CompleteOnboardingStepRequestSchema,
  type SignContractRequestSchema,
} from "@my-wife/contracts";
import type { z } from "zod";
import type { OnboardingStep } from "./onboarding";

/** First-time setup step 5: the cycle to sign, the signature and the end of setup. */

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

async function request(doFetch: FetchLike, url: string, init: RequestInit): Promise<unknown> {
  try {
    const res = await doFetch(url, init);
    return await res.json();
  } catch {
    return null;
  }
}

const post = (body?: unknown): RequestInit => ({
  method: "POST",
  ...(body === undefined
    ? {}
    : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
});

export type SigningCycle = { ok: true; cycleId: string } | { ok: false; errorKey: string };

/** The first cycle draft, made after step 2. */
export async function loadSigningCycle(deps: { fetch?: FetchLike } = {}): Promise<SigningCycle> {
  const body = await request(deps.fetch ?? fetch, "/api/budget/overview", { cache: "no-store" });
  const answer = BudgetOverviewResponseSchema.safeParse(body);
  if (answer.success && answer.data.ok) return { ok: true, cycleId: answer.data.data.cycle.id };
  const noCycle =
    answer.success && !answer.data.ok && answer.data.error.code === "budget.cycle_not_found";
  return { ok: false, errorKey: `onboarding.sign.error${noCycle ? ".noCycle" : ""}` };
}

export type SignResult = { ok: true } | { ok: false; errorKey: string; missing?: OnboardingStep[] };

/**
 * Signs the contract of the cycle, records the step and finishes setup. Nothing is signed while
 * another required item is open: signing starts the trial, so the account must be able to finish.
 * Signing is idempotent in the rules service, so a retry after a later failure is safe.
 */
export async function signContract(
  cycleId: string,
  deps: { fetch?: FetchLike } = {},
): Promise<SignResult> {
  const doFetch = deps.fetch ?? fetch;
  const notSigned = { ok: false, errorKey: "onboarding.sign.error.sign" } as const;
  // Read now, not from the screen: items may have changed since it was opened.
  const progress = SetupProgressResponseSchema.safeParse(
    await request(doFetch, "/api/onboarding/progress", { cache: "no-store" }),
  );
  if (!progress.success || !progress.data.ok) return notSigned;
  const open = progress.data.data.missing.filter((step) => step !== "sign_contract");
  if (open.length > 0) {
    return { ok: false, errorKey: "onboarding.sign.error.incomplete", missing: open };
  }
  const signBody: z.infer<typeof SignContractRequestSchema> = { cycleId };
  const signed = SignContractResponseSchema.safeParse(
    await request(doFetch, "/api/contracts/sign", post(signBody)),
  );
  if (!signed.success || !signed.data.ok) return notSigned;
  const failed = { ok: false, errorKey: "onboarding.sign.error.finish" } as const;
  const stepBody: z.infer<typeof CompleteOnboardingStepRequestSchema> = {
    step: "sign_contract",
    skipped: false,
  };
  const recorded = CompleteOnboardingStepResponseSchema.safeParse(
    await request(doFetch, "/api/onboarding/steps", post(stepBody)),
  );
  if (!recorded.success || !recorded.data.ok) return failed;
  const finished = FinishSetupResponseSchema.safeParse(
    await request(doFetch, "/api/onboarding/finish", post()),
  );
  if (!finished.success) return failed;
  if (finished.data.ok) return { ok: true };
  const { code, missing } = finished.data.error;
  return code === "identity.setup_incomplete" && missing
    ? { ok: false, errorKey: "onboarding.sign.error.incomplete", missing }
    : failed;
}
