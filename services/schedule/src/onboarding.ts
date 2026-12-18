import type { EventEnvelope } from "@my-wife/contracts";
import { todayOf } from "./carry-over";
import { buildDayTemplate, type DayTemplateMinutes } from "./day-template";
import en from "./locales/en.json";
import vi from "./locales/vi.json";
import { zoneSetting } from "./review";
import type { TimetableRows } from "./timetable-rows";

/** The setup step that holds the schedule questions (spec 60 section 4, step 2). */
const QUESTIONS_STEP = "qa_templates";

const LOCALES: Record<"vi" | "en", Record<string, string>> = { en, vi };

export interface OnboardingDeps {
  timetableRows: TimetableRows;
  readSettings: (userId: string) => Promise<Record<string, unknown>>;
  locale: "vi" | "en";
  now: () => Date;
  templateMinutes?: DayTemplateMinutes;
}

/**
 * Consumer of `onboarding.step_completed`: fills an untouched timetable sheet with the standard
 * day template, whether the questions were answered or skipped. Safe to redeliver.
 */
export function createOnboardingHandler(deps: OnboardingDeps) {
  return async (event: EventEnvelope): Promise<void> => {
    if (event.type !== "onboarding.step_completed") return;
    if ((event.payload as { step?: unknown }).step !== QUESTIONS_STEP) return;
    const raw = await deps.readSettings(event.userId);
    const today = todayOf(deps.now(), zoneSetting(raw["calendar.time_zone"]));
    deps.timetableRows.seed(
      event.userId,
      buildDayTemplate(raw, today, deps.templateMinutes).map(({ nameKey, ...row }) => ({
        ...row,
        name: LOCALES[deps.locale][`timetable.template.${nameKey}`]!,
      })),
      today,
    );
  };
}
