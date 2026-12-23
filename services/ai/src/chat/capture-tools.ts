import type { BudgetClient, ScheduleClient } from "../clients";
import type { LlmTool } from "../llm/provider";
import type { ToolBackends } from "../tools";
import { resolveDay } from "./capture";

/**
 * The quick-capture tools as the model sees them (spec 30 section 2). The date is given so that
 * "next Friday" can become a day.
 */
export const captureTools = (today: string): readonly LlmTool[] => [
  {
    name: "record_cash_expense",
    description:
      "Record a cash expense the user says they have already paid. Not for plans, questions or bank transfers.",
    parameters: {
      type: "object",
      properties: {
        amountVnd: { type: "integer", description: "Amount in Vietnamese dong, above zero." },
        note: { type: "string", description: "What was bought, in the user's words." },
      },
      required: ["amountVnd"],
    },
  },
  {
    name: "create_task",
    description: "Add a task the user asks to add or says they have to do.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        day: {
          type: "string",
          description: `today, tomorrow or a date as YYYY-MM-DD. Today is ${today}.`,
        },
        estimatedMinutes: { type: "integer" },
      },
      required: ["title"],
    },
  },
];

/** The same write paths as `/spend` and `/task`. A task without a usable day is for today. */
export function createCaptureBackends(deps: {
  budget: BudgetClient;
  schedule: ScheduleClient;
  timeZone: (userId: string) => Promise<string>;
  now: () => Date;
}): ToolBackends {
  return {
    recordCashExpense: (userId, args) => deps.budget.recordCashExpense(userId, args),
    createTask: async (userId, args) =>
      deps.schedule.createTask(userId, {
        ...args,
        day: args.day ?? resolveDay("today", deps.now(), await deps.timeZone(userId))!,
      }),
  };
}
