import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const catalogs: Record<string, Record<string, string>> = { en, vi };
const NOTE_KEYS = [
  "well.wake_on_time",
  "well.block_streak",
  "well.all_done",
  "well.no_faults",
  "well.clean_streak",
  "watch.late_start",
  "watch.late_today",
  "watch.tasks_unfinished",
  "watch.late",
  "watch.faults",
  "watch.faults_at_max",
  "watch.overspent",
  "watch.estimates_overran",
];

describe("review note sentences", () => {
  it("has a sentence in both locales for every key the schedule service can choose", () => {
    const missing = Object.entries(catalogs).flatMap(([locale, catalog]) =>
      NOTE_KEYS.filter((k) => !catalog[`schedule.review.${k}`]).map((k) => `${locale} ${k}`),
    );
    expect(missing).toEqual([]);
  });
  it("names the seven weekdays in both locales", () => {
    for (const catalog of Object.values(catalogs)) {
      for (const d of [
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
      ]) {
        expect(catalog[`schedule.weekday_long.${d}`]).toBeTruthy();
      }
    }
  });
});

describe("companion facts", () => {
  it("publishes, reads and clears the facts of a screen", async () => {
    const facts = await import("../lib/companion-facts");
    expect(facts.screenNeedsFacts("schedule")).toBe(true);
    expect(facts.screenNeedsFacts("budget")).toBe(false);
    expect(facts.readRemarkFacts("schedule")).toBeUndefined();
    let calls = 0;
    const stop = facts.subscribeRemarkFacts(() => (calls += 1));
    facts.publishRemarkFacts("schedule", { tasksToday: 5, nextBlock: "Lunch" });
    expect(facts.readRemarkFacts("schedule")).toEqual({ tasksToday: 5, nextBlock: "Lunch" });
    facts.publishRemarkFacts("schedule", null);
    expect(facts.readRemarkFacts("schedule")).toBeNull();
    facts.clearRemarkFacts("schedule");
    expect(facts.readRemarkFacts("schedule")).toBeUndefined();
    expect(calls).toBe(3);
    stop();
  });
  it("sends the facts with the remark request", async () => {
    const { loadRemark } = await import("../lib/companion");
    let body = "";
    const doFetch = async (_url: string, init?: RequestInit) => {
      body = String(init?.body);
      return new Response("{}", { status: 500 });
    };
    await loadRemark("schedule", "en", doFetch, { tasksToday: 5, nextBlock: "Lunch" });
    expect(JSON.parse(body)).toEqual({
      screen: "schedule",
      locale: "en",
      facts: { tasksToday: 5, nextBlock: "Lunch" },
    });
  });
});
