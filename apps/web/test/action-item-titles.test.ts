import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const ROOT = join(__dirname, "../../..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith(".ts") ? [path] : [];
  });
}

/** Keys a producer builds from the item kind, so no source file spells them out. */
const BUILT_FROM_KIND = [
  "balance_mismatch",
  "cycle_funding",
  "template_confirmation",
  "transaction_unassigned",
].map((kind) => `budget.action.${kind}`);

/** Every `<owner>.…action.…` title key written in a producer or in the demo seed. */
const published = new Set([
  ...BUILT_FROM_KIND,
  ...[
    ...readdirSync(join(ROOT, "services")).flatMap((s) =>
      sources(join(ROOT, "services", s, "src")),
    ),
    ...sources(join(ROOT, "apps/dev-runner/src")),
  ].flatMap((file) =>
    [
      ...readFileSync(file, "utf8").matchAll(
        /["']((?:ai|budget|ingest|rules|identity|notify|schedule|sync)(?:\.[a-z_]+)*\.action\.[a-z_]+)["']/g,
      ),
    ].map((m) => m[1]!),
  ),
]);

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("action item titles", () => {
  it("finds the keys the producers publish", () => {
    expect([...published].sort()).toEqual([
      "ai.action.llm_key_failed",
      "budget.action.balance_mismatch",
      "budget.action.commitment_unsigned",
      "budget.action.cycle_funding",
      "budget.action.template_confirmation",
      "budget.action.transaction_unassigned",
      "identity.action.setup_questions",
      "ingest.action.bank_mail_failed",
      "notify.action.chat_bot_failed",
      "notify.action.question_open",
      "rules.action.fault_pending_reason",
      "rules.action.penalty_due",
      "rules.action.penalty_due_undated",
      "schedule.action.task_late",
      "schedule.action.task_missed",
      "sync.calendar.action.failed",
      "sync.calendar.action.mismatch",
      "sync.calendar.action.not_connected",
    ]);
  });

  it.each([...published])("has %s in vi and en with the same parameters", (key) => {
    const en_ = (en as Record<string, string>)[key];
    const vi_ = (vi as Record<string, string>)[key];
    expect(en_).toBeTruthy();
    expect(vi_).toBeTruthy();
    expect(placeholders(vi_!)).toEqual(placeholders(en_!));
  });
});
