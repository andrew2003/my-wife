import {
  BudgetOverviewResponseSchema,
  ListFaultsResponseSchema,
  SETTINGS,
} from "@my-wife/contracts";
import { getJson, InternalCallError } from "../clients/http";
import { createHttpProvider, type LlmProvider } from "../llm";
import type { HandoverFact } from "./handover-service";

/** How many of the newest faults are counted to find the task the user is often late for. */
const FAULT_PAGE = 100;

export interface ModelCheckOptions {
  /** Read per request, so a runner may learn the URL after the service was built. */
  budgetUrl: () => string;
  rulesUrl: () => string;
  readSettings: (userId: string) => Promise<Record<string, unknown>>;
  /** Used for the internal reads and the provider calls. */
  fetchFn?: typeof fetch;
}

/** Keeps a stored name on its own data line. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * What the ai service needs to run a handover test: an adapter for the candidate model and the
 * facts it is graded on, computed by code from the user's current data. A source that cannot be
 * read yields no fact at all, so nothing is enabled on a partial test.
 */
export function createModelCheck(options: ModelCheckOptions) {
  const fetchFn = options.fetchFn ?? fetch;

  /** The category with the largest weekly limit among those with money left this week. */
  async function budgetFact(userId: string): Promise<HandoverFact | null> {
    let data: unknown;
    try {
      data = await getJson(fetchFn, "budget", `${options.budgetUrl()}/budget/overview`, userId);
    } catch (error) {
      // No budget cycle yet.
      if (error instanceof InternalCallError && error.status === 404) return null;
      throw error;
    }
    const parsed = BudgetOverviewResponseSchema.parse({ ok: true, data });
    if (!parsed.ok) throw new InternalCallError("budget", 200);
    const open = parsed.data.categories
      .filter((c) => c.remainingVnd > 0)
      .sort((a, b) => b.weeklyLimitVnd - a.weeklyLimitVnd);
    const [asked] = open;
    if (!asked) return null;
    return {
      id: "category_left",
      expected: String(asked.remainingVnd),
      params: { category: oneLine(asked.category.name) },
      data: open.map((c) => ({
        key: "ai.handover.data.category",
        params: { category: oneLine(c.category.name), amount: c.remainingVnd },
      })),
    };
  }

  /** The block with strictly the most late starts; a tie has no single right answer. */
  async function lateFact(userId: string): Promise<HandoverFact | null> {
    const data = await getJson(
      fetchFn,
      "rules",
      `${options.rulesUrl()}/faults?limit=${FAULT_PAGE}`,
      userId,
    );
    const parsed = ListFaultsResponseSchema.parse({ ok: true, data });
    if (!parsed.ok) throw new InternalCallError("rules", 200);
    const counts = new Map<string, number>();
    for (const fault of parsed.data.faults) {
      // A fault the system waived (an outage, an incident) says nothing about the user.
      if (fault.type !== "late_start" || fault.outcome === "waived_system" || !fault.block)
        continue;
      const title = oneLine(fault.block.title);
      counts.set(title, (counts.get(title) ?? 0) + 1);
    }
    const ranked = [...counts].sort((a, b) => b[1] - a[1]);
    const [top, next] = ranked;
    if (!top || top[1] === next?.[1]) return null;
    return {
      id: "late_task",
      expected: top[0],
      others: ranked.slice(1).map(([task]) => task),
      data: ranked.map(([task, count]) => ({
        key: "ai.handover.data.late",
        params: { task, count },
      })),
    };
  }

  /** Asked only when the user has no budget or lateness data yet, so there is still a test. */
  async function timeZoneFact(userId: string): Promise<HandoverFact> {
    const def = SETTINGS["calendar.time_zone"];
    const stored = def.schema.safeParse((await options.readSettings(userId))["calendar.time_zone"]);
    const zone = stored.success ? stored.data : def.default;
    return {
      id: "time_zone",
      expected: zone,
      data: [{ key: "ai.handover.data.time_zone", params: { zone } }],
    };
  }

  return {
    providerFor: (candidate: { provider: string; model: string; apiKey: string }): LlmProvider =>
      createHttpProvider(candidate, fetchFn),
    handoverFacts: async (userId: string): Promise<HandoverFact[]> => {
      try {
        const read = await Promise.all([budgetFact(userId), lateFact(userId)]);
        const facts = read.filter((fact) => fact !== null);
        return facts.length > 0 ? facts : [await timeZoneFact(userId)];
      } catch {
        return [];
      }
    },
  };
}
