import type { Locale } from "@my-wife/contracts";
import type { MemoryStore } from "@my-wife/ai";

/** Stable ids of the demo memories, so a repeated seed never duplicates a row. */
export const DEMO_MEMORY_IDS = {
  coffee: "demo-memory-coffee",
  afternoon: "demo-memory-afternoon",
  onion: "demo-memory-onion",
  rent: "demo-memory-rent",
  proposal: "demo-memory-proposal",
  summary: "demo-memory-summary",
} as const;

export interface DemoMemoriesDeps {
  store: MemoryStore;
  userId: string;
  /** The simulated time; every memory is dated before it. */
  now: Date;
  locale: Locale;
}

/** Local noon, `daysAgo` days before today (Asia/Ho_Chi_Minh, no daylight saving). */
function daysBefore(now: Date, daysAgo: number): Date {
  const local = new Date(now.getTime() + 7 * 3_600_000);
  const noon = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate() - daysAgo,
    12,
  );
  return new Date(noon - 7 * 3_600_000);
}

/**
 * The memories of the memory editor (B-114): four confirmed facts, one of them edited by the
 * user, plus one unconfirmed proposal and one summary that the editor must not list. The facts
 * are made-up user content in the deployment language; none holds a bank account number.
 */
export async function seedDemoMemories(deps: DemoMemoriesDeps): Promise<void> {
  const { store, userId, now, locale } = deps;
  const vi = locale === "vi";
  const rows = [
    {
      id: DEMO_MEMORY_IDS.coffee,
      source: "user_answer",
      daysAgo: 2,
      fact: vi
        ? "Cà phê ở quán đầu ngõ là ăn ngoài (AN)"
        : "Coffee at the corner shop counts as eating out (AN)",
    },
    {
      id: DEMO_MEMORY_IDS.afternoon,
      source: "user_answer",
      daysAgo: 4,
      fact: vi
        ? "Anh hay trễ khối code buổi chiều"
        : "I am often late for the afternoon code block",
    },
    {
      id: DEMO_MEMORY_IDS.onion,
      source: "user_edit",
      daysAgo: 7,
      fact: vi ? "Anh không ăn hành" : "I do not eat onions",
    },
    {
      id: DEMO_MEMORY_IDS.rent,
      source: "user_answer",
      daysAgo: 10,
      fact: vi ? "Tiền nhà trả vào ngày 5 hằng tháng" : "Rent is paid on the 5th of every month",
    },
    {
      id: DEMO_MEMORY_IDS.proposal,
      source: "model_proposal",
      daysAgo: 1,
      fact: vi ? "Anh thích uống cà phê sữa đá" : "I like iced milk coffee",
    },
    {
      id: DEMO_MEMORY_IDS.summary,
      source: "summary",
      daysAgo: 3,
      fact: vi
        ? "Tóm tắt: tuần qua anh chủ yếu hỏi về chi tiêu ăn uống."
        : "Summary: last week the conversation was mostly about food spending.",
    },
  ] as const;
  const existing = new Set((await store.list(userId)).map((r) => r.id));
  for (const { daysAgo, ...row } of rows) {
    if (existing.has(row.id)) continue;
    await store.add({ ...row, userId, createdAt: daysBefore(now, daysAgo) });
  }
}
