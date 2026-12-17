import { describe, expect, it } from "vitest";
import { summarizeAccountCategories } from "../src/account-summary";

const category = (id: string, bankAccountId: string, cycleLimitVnd: number) => ({
  id,
  name: `name-${id}`,
  bankAccountId,
  cycleLimitVnd,
});

describe("summarizeAccountCategories", () => {
  it.each([
    { name: "no category at all", categories: [], ids: [], total: 0 },
    {
      name: "only categories of other accounts",
      categories: [category("c1", "other", 100_000)],
      ids: [],
      total: 0,
    },
    {
      name: "one category",
      categories: [category("c1", "a1", 1_500_000)],
      ids: ["c1"],
      total: 1_500_000,
    },
    {
      name: "several categories, in their order, without those of other accounts",
      categories: [
        category("c2", "a1", 2_000_001),
        category("x", "other", 9_000_000),
        category("c1", "a1", 999_999),
        category("u", "unassigned", 5),
      ],
      ids: ["c2", "c1"],
      total: 3_000_000,
    },
    {
      name: "a category with a limit of 0 is still listed",
      categories: [category("c1", "a1", 0)],
      ids: ["c1"],
      total: 0,
    },
  ])("$name", ({ categories, ids, total }) => {
    expect(summarizeAccountCategories("a1", categories)).toEqual({
      categories: ids.map((id) => ({ id, name: `name-${id}` })),
      cycleAmountVnd: total,
    });
  });
});
