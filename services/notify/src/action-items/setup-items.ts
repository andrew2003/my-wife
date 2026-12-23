/**
 * `setup_incomplete` (spec 31 section 4): the setup questions were skipped and no setting that
 * answers one of them holds a user value yet (ADR 0146).
 */
import {
  CompleteOnboardingStepResponseSchema,
  GetSettingsResponseSchema,
  SETTINGS,
  type ActionItemReport,
  type SettingKey,
} from "@my-wife/contracts";

/** The settings the setup questions are stored as; `identity` keeps the same list. */
export const SETUP_ANSWER_KEYS: readonly SettingKey[] = [
  "routine.wake.time",
  "routine.sleep.start",
  "schedule.work_start",
  "schedule.work_end",
  "schedule.best_focus_start",
  "schedule.best_focus_end",
  "budget.cycle_total_vnd",
  "budget.cycle_weeks",
  "budget.fixed_costs_note",
  "budget.first_account_bank",
];

export interface SetupReads {
  /** `GET` of an identity route for the user, already checked for success. */
  read: (path: string) => Promise<unknown>;
  isActive: () => Promise<boolean>;
}

/** The complete current set of owner `identity`; throws when it cannot be told. */
export async function readSetupItems(reads: SetupReads): Promise<ActionItemReport[]> {
  // The read answers with the same fields as the write, and `completed`, which is not needed.
  const step = CompleteOnboardingStepResponseSchema.parse(
    await reads.read("/onboarding/steps/qa_templates"),
  );
  if (!step.ok) throw new Error(step.error.code);
  if (!step.data.skipped) return [];
  const settings = GetSettingsResponseSchema.parse(await reads.read("/settings"));
  if (!settings.ok) throw new Error(settings.error.code);
  const { values } = settings.data;
  const answered = SETUP_ANSWER_KEYS.some(
    (key) =>
      values[key] !== undefined &&
      JSON.stringify(values[key]) !== JSON.stringify(SETTINGS[key].default),
  );
  if (answered || !(await reads.isActive())) return [];
  return [
    {
      kind: "setup_incomplete",
      ownerService: "identity",
      ref: "setup-questions",
      title: { key: "identity.action.setup_questions", params: {} },
      dueAt: null,
      link: "/routines",
    },
  ];
}
