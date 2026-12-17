import {
  GetSettingsResponseSchema,
  SETTINGS,
  SetupProgressResponseSchema,
  type BudgetCategory,
  type BudgetCycle,
  type CompleteOnboardingStepRequestSchema,
  type OnboardingStepSchema,
  type SettingKey,
} from "@my-wife/contracts";
import type { z } from "zod";
import type { Locale } from "./i18n";
import { digitsOnly } from "./money-input";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type OnboardingStep = z.infer<typeof OnboardingStepSchema>;
export type SetupProgress = Extract<
  z.infer<typeof SetupProgressResponseSchema>,
  { ok: true }
>["data"];
export type SettingValues = Partial<Record<SettingKey, unknown>>;

/** The screens of the step 1 tour, in the order of the artboard. */
export const TOUR_SCREENS = [
  "home",
  "schedule",
  "budget",
  "routines",
  "inbox",
  "todo",
  "settings",
] as const;

export type FieldType = "time" | "money" | "count" | "text";

/** The ten inputs of step 2, in the order of the artboard; each answers one user setting. */
export const QUESTIONS = [
  { key: "routine.wake.time", type: "time", labelKey: "onboarding.qa.wake" },
  { key: "routine.sleep.start", type: "time", labelKey: "onboarding.qa.sleep" },
  { key: "schedule.work_start", type: "time", labelKey: "onboarding.qa.workStart" },
  { key: "schedule.work_end", type: "time", labelKey: "onboarding.qa.workEnd" },
  { key: "schedule.best_focus_start", type: "time", labelKey: "onboarding.qa.focusFrom" },
  { key: "schedule.best_focus_end", type: "time", labelKey: "onboarding.qa.focusTo" },
  { key: "budget.cycle_total_vnd", type: "money", labelKey: "onboarding.qa.cycleTotal" },
  { key: "budget.cycle_weeks", type: "count", labelKey: "onboarding.qa.cycleWeeks" },
  {
    key: "budget.fixed_costs_note",
    type: "text",
    labelKey: "onboarding.qa.fixedCosts",
    placeholderKey: "onboarding.qa.fixedCosts.placeholder",
    maxLength: 500,
  },
  {
    key: "budget.first_account_bank",
    type: "text",
    labelKey: "onboarding.qa.bank",
    placeholderKey: "onboarding.qa.bank.placeholder",
    maxLength: 100,
  },
] as const satisfies readonly {
  key: SettingKey;
  type: FieldType;
  labelKey: string;
  placeholderKey?: string;
  maxLength?: number;
}[];

export type QuestionKey = (typeof QUESTIONS)[number]["key"];
/** What the inputs hold; money and counts are digits only. */
export type FormValues = Partial<Record<QuestionKey, string>>;

/** The saved answers to prefill: a value equal to the registry default counts as not answered. */
export function savedValues(values: SettingValues): FormValues {
  const saved: FormValues = {};
  for (const { key } of QUESTIONS) {
    const value = values[key];
    if (value !== undefined && value !== SETTINGS[key].default) saved[key] = String(value);
  }
  return saved;
}

function normalized(type: FieldType, raw: string): string {
  if (type === "money") {
    const digits = digitsOnly(raw);
    // A budget of 0 is "not given".
    return Number(digits) === 0 ? "" : digits;
  }
  return raw.trim();
}

export type Built =
  { ok: true; answers: SettingValues } | { ok: false; keys: readonly QuestionKey[] };

/** Only what changed since it was saved; a cleared field goes back to the registry default. */
export function buildAnswers(form: FormValues, saved: FormValues): Built {
  const answers: SettingValues = {};
  for (const { key, type } of QUESTIONS) {
    const value = normalized(type, form[key] ?? "");
    if (value === normalized(type, saved[key] ?? "")) continue;
    if (value === "") {
      answers[key] = SETTINGS[key].default;
      continue;
    }
    const parsed = SETTINGS[key].schema.safeParse(
      type === "money" || type === "count" ? Number(value) : value,
    );
    if (!parsed.success) return { ok: false, keys: [key] };
    answers[key] = parsed.data;
  }
  return { ok: true, answers };
}

/** The setup items behind each of the five steps. */
const STEP_ITEMS: Record<number, readonly OnboardingStep[]> = {
  1: ["tour"],
  2: ["qa_templates"],
  3: ["connect_channel", "llm_key", "time_zone", "notifications_camera_install", "do_not_disturb"],
  4: ["receipt_email_commitment", "forwarding_confirmation", "mail_forwarding"],
  5: ["sign_contract"],
};
const STEP_NUMBERS = [1, 2, 3, 4, 5] as const;

/**
 * The step to open on arrival: the first one with a pending item, or the last one. Identity's
 * `resumeStep` orders the Do Not Disturb item after bank mail, so it would skip step 3.
 */
export function resumeStepNumber(items: SetupProgress["items"]): number {
  const pending = (step: OnboardingStep) =>
    items.some((item) => item.step === step && item.status === "pending");
  return STEP_NUMBERS.find((n) => STEP_ITEMS[n]!.some(pending)) ?? 5;
}

/** Steps whose items are all complete; an optional item may also be skipped. */
export function doneSteps(items: SetupProgress["items"]): Set<number> {
  const complete = (step: OnboardingStep) => {
    const item = items.find((i) => i.step === step);
    return item?.status === "done" || (item?.status === "skipped" && !item.required);
  };
  return new Set(STEP_NUMBERS.filter((n) => STEP_ITEMS[n]!.every(complete)));
}

/** Required items of a step that are still open; the Do Not Disturb note is never one. */
export function missingCount(step: number, missing: readonly OnboardingStep[]): number {
  return missing.filter((item) => item !== "do_not_disturb" && STEP_ITEMS[step]?.includes(item))
    .length;
}

async function send(
  doFetch: FetchLike,
  method: "POST" | "PUT",
  url: string,
  body: unknown,
): Promise<number> {
  try {
    const res = await doFetch(url, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.status;
  } catch {
    return 0;
  }
}
const succeeded = (status: number) => status >= 200 && status < 300;

async function read(doFetch: FetchLike, url: string): Promise<unknown> {
  try {
    const res = await doFetch(url, { cache: "no-store" });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** Progress and settings, or null when either cannot be read. */
export async function loadSetup(
  doFetch: FetchLike = fetch,
): Promise<{ progress: SetupProgress; values: SettingValues } | null> {
  const [progressBody, settingsBody] = await Promise.all([
    read(doFetch, "/api/onboarding/progress"),
    read(doFetch, "/api/settings"),
  ]);
  const progress = SetupProgressResponseSchema.safeParse(progressBody);
  const settings = GetSettingsResponseSchema.safeParse(settingsBody);
  if (!progress.success || !progress.data.ok || !settings.success || !settings.data.ok) return null;
  return { progress: progress.data.data, values: settings.data.data.values };
}

/** Records a step as done or skipped. */
export async function completeStep(
  step: OnboardingStep,
  skipped: boolean,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  const body: z.infer<typeof CompleteOnboardingStepRequestSchema> = { step, skipped };
  return succeeded(await send(doFetch, "POST", "/api/onboarding/steps", body));
}

/** Switches the language at once and goes back to the saved one if the profile refuses it. */
export async function pickLanguage(
  next: Locale,
  current: Locale,
  apply: (locale: Locale) => void,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  apply(next);
  const ok = succeeded(await send(doFetch, "PUT", "/api/profile/locale", { locale: next }));
  if (!ok) apply(current);
  return ok;
}

export type SubmitResult =
  | { ok: true }
  | { ok: false; errorKey: "onboarding.error.save" }
  | { ok: false; errorKey: "onboarding.error.invalid"; keys: readonly QuestionKey[] };

/**
 * Ends step 2. Changed answers are saved first (never on Skip); completing the step then makes
 * the services build the timetable and the first budget draft, with templates for the blanks.
 */
export async function submitQuestions(
  form: FormValues,
  saved: FormValues,
  skipped: boolean,
  doFetch: FetchLike = fetch,
): Promise<SubmitResult> {
  if (!skipped) {
    const built = buildAnswers(form, saved);
    if (!built.ok) return { ok: false, errorKey: "onboarding.error.invalid", keys: built.keys };
    const sent = Object.keys(built.answers) as QuestionKey[];
    if (sent.length > 0) {
      const status = await send(doFetch, "POST", "/api/onboarding/setup-answers", {
        answers: built.answers,
      });
      // The refusal does not say which answer, so every answer that was sent is named.
      if (status === 400) return { ok: false, errorKey: "onboarding.error.invalid", keys: sent };
      if (!succeeded(status)) return { ok: false, errorKey: "onboarding.error.save" };
    }
  }
  return (await completeStep("qa_templates", skipped, doFetch))
    ? { ok: true }
    : { ok: false, errorKey: "onboarding.error.save" };
}

/** What `GET /budget/sample-cycle` returns, as far as the contract summary shows it. */
export interface SampleCycle {
  cycle: Pick<BudgetCycle, "id" | "weeks" | "firstDay">;
  categories: Pick<BudgetCategory, "id" | "name" | "shortCode" | "cycleLimitVnd">[];
}

export interface SampleCycleDeps {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  /** How many times the draft is read while budget generates it from the step event. */
  attempts?: number;
}

const DEFAULT_ATTEMPTS = 8;
const RETRY_DELAY_MS = 1000;

/** The first cycle draft the contract is signed for. */
export async function loadSampleCycle(deps: SampleCycleDeps = {}): Promise<SampleCycle | null> {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < (deps.attempts ?? DEFAULT_ATTEMPTS); i++) {
    if (i > 0) await sleep(RETRY_DELAY_MS);
    const body = (await read(doFetch, "/api/budget/sample-cycle")) as {
      ok?: boolean;
      data?: SampleCycle;
    } | null;
    if (body?.ok && body.data) return body.data;
  }
  return null;
}
