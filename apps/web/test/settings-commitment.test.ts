import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SettingsCommitmentView } from "../components/settings-commitment-view";
import {
  commitmentModel,
  dayRange,
  loadCommitment,
  type CommitmentData,
} from "../lib/settings-commitment";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const signed = {
  state: "signed" as const,
  cycleId: "c1",
  contractRequired: false,
  looseningLockedUntil: null,
  contractId: "k1",
  signedAt: "2026-11-16T00:30:00.000Z",
  thresholds: [
    { points: 3, amountVnd: 50000 },
    { points: 6, amountVnd: 100000 },
    { points: 10, amountVnd: 200000 },
  ],
  weeklyCapVnd: 200000,
  penaltySavingsUnlock: { kind: "goal" as const, value: "5000000" },
};
const cell = (field: string, value: string) => ({ field, value, editable: false });
const routine = (over: Record<string, unknown>) => {
  const chosen = {
    id: "wake",
    kind: "wake",
    name: null,
    time: "06:30",
    leadMinutes: 0,
    level: "commit",
    commit: { method: "photo_challenge", graceMinutes: 15, faultWeight: 1 },
    pendingChange: null,
    heldChanges: [],
    week: [],
    streak: 0,
    ...over,
  };
  // Nothing is held unless a test says otherwise.
  const inForce = { time: chosen.time, dueTime: chosen.time, ...chosen.commit };
  return { inForce, ...chosen, ...over };
};
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const data: CommitmentData = {
  contract: signed,
  sheet: {
    cycle: {
      id: "c1",
      state: "running",
      firstDay: "2026-11-16",
      lastDay: "2026-12-13",
      weeks: 4,
      weekIndex: 2,
      totalVnd: 10000000,
      weekSplit: "even",
      weekLimitsVnd: [2500000, 2500000, 2500000, 2500000],
    },
    categories: [
      { entityId: "AN", cells: [cell("name", "Eating out and coffee")] },
      { entityId: "GT", cells: [cell("name", "Entertainment")] },
      { entityId: "A", cells: [cell("name", "A")] },
      { entityId: "B", cells: [cell("name", "B")] },
      { entityId: "C", cells: [cell("name", "C")] },
    ],
  },
  accountKinds: ["penalty_savings", "spending", "spending"],
  settings: {
    "calendar.time_zone": "Asia/Ho_Chi_Minh",
    "penalty.want_deduction_order": ["AN", "GT"],
    "reward.clean_streak_days": 14,
    "reward.unlock_amount_vnd": 200000,
    "penalty.withdrawal_extra_percent": 10,
    "monitor.supervision_level": "full",
  },
  rewardCategoryId: "AN",
  rows: [
    {
      name: "Deep work block",
      start: "09:00",
      end: "10:30",
      monitored: true,
      repeatDays: DAYS,
    },
    { name: "Lunch", start: "12:00", end: "13:00", monitored: false, repeatDays: DAYS },
  ] as CommitmentData["rows"],
  routines: [
    routine({}),
    routine({ id: "sleep", kind: "sleep", level: "remind" }),
  ] as CommitmentData["routines"],
};

const texts = (d: CommitmentData, locale: "en" | "vi" = "en") =>
  commitmentModel(d, locale).rows.map((r) => r.text);

describe("commitment model", () => {
  it("shows the committed values in force, not a held choice", () => {
    const held = routine({
      time: "07:00",
      commit: { method: "button", graceMinutes: 30, faultWeight: 1 },
      inForce: {
        time: "06:30",
        dueTime: "06:30",
        method: "photo_challenge",
        graceMinutes: 15,
        faultWeight: 1,
      },
      heldChanges: [{ field: "time", effectiveFrom: "2026-11-29T17:00:00.000Z" }],
    });
    const rows = texts({ ...data, routines: [held] as CommitmentData["routines"] });
    expect(rows[7]).toBe("Wake up 06:30, confirmed by photo, 15 minutes of grace.");
  });

  it("writes the eight rows of the artboard", () => {
    const model = commitmentModel(data, "en");
    expect(model.title).toBe("Commitment for cycle 16/11 – 13/12");
    expect(model.chip).toEqual({ text: "Signed 16/11 · view only", tone: "ok" });
    expect(model.rows.map((r) => r.label)).toEqual([
      "Budget",
      "Bank accounts",
      "Penalty tiers and cap",
      "Penalty deduction order",
      "Reward",
      "Penalty savings fund opens",
      "Focus monitoring windows",
      "Routines at Commit level",
    ]);
    expect(texts(data)).toEqual([
      "10.000.000 ₫ for 4 weeks, split evenly at 2.500.000 ₫ per week, 5 categories.",
      "2 spending accounts and 1 penalty savings account.",
      "3 points: 50.000 ₫ · 6 points: 100.000 ₫ · 10 points: 200.000 ₫. Cap 200.000 ₫ per week.",
      "Eating out and coffee → Entertainment. Need categories are never deducted.",
      "After 14 clean days, 200.000 ₫ is unlocked for the first Want category.",
      "When the fund reaches 5.000.000 ₫. Early withdrawal must be repaid plus 10%.",
      "Deep work block 09:00 – 10:30 from Monday to Saturday, camera analysed on the device only.",
      "Wake up 06:30, confirmed by photo, 15 minutes of grace.",
    ]);
  });
  it("links each part to the screen that edits it", () => {
    expect(commitmentModel(data, "en").rows.map((r) => [r.href, r.cta])).toEqual([
      ["/budget/sheet?tab=cycle", "Edit in the Budget sheet"],
      ["/budget/sheet?tab=accounts", "Edit in the Budget sheet"],
      ["/budget/sheet?tab=rules", "Edit in Rewards and penalties"],
      ["/budget/sheet?tab=rules", "Edit in Rewards and penalties"],
      ["/budget/sheet?tab=rules", "Edit in Rewards and penalties"],
      ["/budget/sheet?tab=rules", "Edit in Rewards and penalties"],
      ["/schedule/timetable", "Edit in Schedule"],
      ["/routines", "Edit in Routines"],
    ]);
  });
  it("writes the Vietnamese rows", () => {
    expect(texts(data, "vi")[0]).toBe(
      "10.000.000 ₫ cho 4 tuần, chia đều 2.500.000 ₫ mỗi tuần, 5 hạng mục.",
    );
    expect(texts(data, "vi")[6]).toBe(
      "Deep work block 09:00 – 10:30 từ thứ Hai tới thứ Bảy, camera chỉ phân tích trên máy.",
    );
  });
  it("has variants for data the artboard does not draw", () => {
    const out = texts({
      ...data,
      sheet: { ...data.sheet!, cycle: { ...data.sheet!.cycle, weekSplit: "manual" } },
      contract: {
        ...signed,
        penaltySavingsUnlock: { kind: "maturity_date", value: "2027-03-31" },
      },
      rewardCategoryId: null,
      rows: [],
      routines: [],
    });
    expect(out[0]).toBe("10.000.000 ₫ for 4 weeks, split by hand, 5 categories.");
    expect(out[4]).toBe(
      "After 14 clean days, 200.000 ₫ is unlocked from the penalty savings fund.",
    );
    expect(out[5]).toBe("On 31/03/2027. Early withdrawal must be repaid plus 10%.");
    expect(out[6]).toBe(en["settings.contract.monitor.none"]);
    expect(out[7]).toBe(en["settings.contract.routines.none"]);
  });
  it("shows the values in force under a late chip while unsigned", () => {
    const model = commitmentModel(
      {
        ...data,
        contract: {
          state: "unsigned",
          cycleId: "c1",
          contractRequired: true,
          looseningLockedUntil: null,
          contractId: null,
        },
        settings: {
          ...data.settings,
          "fault.thresholds": [{ points: 2, amountVnd: 10000 }],
          "penalty.weekly_cap_vnd": 90000,
          "contract.penalty_savings_unlock": "end_of_first_cycle_after_trial",
        },
      },
      "en",
    );
    expect(model.chip).toEqual({ text: en["settings.contract.unsigned"], tone: "late" });
    expect(model.rows[2]?.text).toBe("2 points: 10.000 ₫. Cap 90.000 ₫ per week.");
    expect(model.rows[5]?.text).toContain("first cycle after the trial");
  });
  it("says not recorded for what a signed contract does not hold", () => {
    const stub: CommitmentData = {
      ...data,
      contract: {
        ...signed,
        thresholds: [],
        weeklyCapVnd: 0,
        penaltySavingsUnlock: { kind: "goal", value: "stub" },
      },
      settings: {
        ...data.settings,
        "fault.thresholds": [{ points: 2, amountVnd: 10000 }],
        "penalty.weekly_cap_vnd": 90000,
      },
    };
    for (const locale of ["en", "vi"] as const) {
      const out = texts(stub, locale);
      const dict = locale === "en" ? en : vi;
      expect(out[2]).toBe(dict["settings.contract.tiers_unrecorded"]);
      expect(out[5]).toContain(dict["settings.contract.unlock.unrecorded"]);
      expect(out[5]).not.toContain("stub");
    }
    expect(texts(stub)[5]).toBe(
      "The opening condition was not recorded. Early withdrawal must be repaid plus 10%.",
    );
  });
  it("shows one muted line and no rows without a cycle", () => {
    const model = commitmentModel({ ...data, contract: null }, "en");
    expect(model.rows).toEqual([]);
    expect(model.empty).toBe(true);
  });
  it("keeps the label and link of a row whose route failed", () => {
    const model = commitmentModel({ ...data, accountKinds: null, routines: null }, "en");
    expect(model.rows[1]).toMatchObject({ text: null, label: "Bank accounts" });
    expect(model.rows[7]).toMatchObject({ text: null, href: "/routines" });
  });
  it("reads a run of days, a list of days and a single day", () => {
    expect(dayRange(DAYS as never, "en")).toBe("from Monday to Saturday");
    expect(dayRange(["friday", "monday", "wednesday"], "en")).toBe(
      "on Monday, Wednesday and Friday",
    );
    expect(dayRange(["sunday"], "en")).toBe("on Sunday");
  });
});

const envelope = (value: unknown) =>
  new Response(JSON.stringify({ ok: true, data: value }), {
    headers: { "content-type": "application/json" },
  });

describe("loadCommitment", () => {
  it("is an error when the contract status fails", async () => {
    const res = await loadCommitment(async () => new Response("{}", { status: 500 }));
    expect(res.status).toBe("error");
  });
  it("calls the mapped routes and keeps the rows of a failed one empty", async () => {
    const urls: string[] = [];
    const res = await loadCommitment(async (url) => {
      urls.push(url);
      return url === "/api/contracts/status"
        ? envelope(signed)
        : new Response("{}", { status: 500 });
    });
    expect(urls.sort()).toEqual([
      "/api/budget/sheet",
      "/api/budget/sheet?tab=accounts",
      "/api/contracts/status",
      "/api/rewards",
      "/api/routines",
      "/api/settings",
      "/api/timetable-rows",
    ]);
    expect(res).toMatchObject({
      status: "ready",
      data: { sheet: null, accountKinds: null, settings: null, rows: null, routines: null },
    });
  });
});

const render = (props: Partial<Parameters<typeof SettingsCommitmentView>[0]> = {}) =>
  renderToStaticMarkup(
    h(SettingsCommitmentView, {
      locale: "en",
      status: "ready",
      data,
      onRefresh: () => undefined,
      ...props,
    }),
  );

describe("commitment view", () => {
  it("is read only, in a focusable bounded list", () => {
    const html = render();
    expect(html).toContain(`aria-label="${en["settings.contract.list_label"]}"`);
    expect(html).toContain('tabindex="0"');
    expect(html).toContain("max-height:470px");
    expect(html).not.toMatch(/<input|<select|<textarea|<button/);
    expect(html.match(/<a /g)).toHaveLength(8);
  });
  it("shows a retry on a failed row", () => {
    const html = render({ data: { ...data, accountKinds: null } });
    expect(html).toContain(en["settings.contract.row_failed"]);
    expect(html).toContain(en["settings.retry"]);
    expect(html).toMatch(/<button type="button" class="settings-alert-retry">/);
  });
  it("has loading, error and no-cycle states", () => {
    expect(render({ status: "loading", data: null })).toContain(en["settings.loading"]);
    expect(render({ status: "error", data: null })).toContain(en["settings.error"]);
    expect(render({ data: { ...data, contract: null } })).toContain(
      en["settings.contract.no_cycle"],
    );
    expect(render({ locale: "vi" })).toContain(vi["settings.contract.help"]);
  });
});
