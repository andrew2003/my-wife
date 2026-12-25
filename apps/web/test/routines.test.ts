import { readFileSync } from "node:fs";
import type { FaultEntry, RoutineView, WakeTodayResponseSchema } from "@my-wife/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { RoutinesView } from "../components/routines-view";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { NAV_ITEMS } from "../lib/nav";
import {
  addRequest,
  cancelLevelChange,
  changeLevel,
  checkinMethodsFor,
  createRoutine,
  deleteRoutine,
  editDraftOf,
  editRequest,
  faultSummary,
  IDLE_UI,
  loadRoutinesScreen,
  pickLevel,
  updateRoutine,
  type RoutinesData,
  type RoutinesUi,
} from "../lib/routines";

type Wake = NonNullable<
  Extract<z.infer<typeof WakeTodayResponseSchema>, { ok: true }>["data"]["wake"]
>;

const ZONE = "Asia/Ho_Chi_Minh";
const WEEK = [23, 24, 25, 26, 27, 28, 29].map((d) => `2026-11-${d}`);

const routine = (over: Partial<RoutineView> = {}): RoutineView => {
  const chosen: Omit<RoutineView, "inForce"> = {
    id: "wake",
    kind: "wake",
    name: null,
    time: "06:30",
    leadMinutes: 0,
    level: "commit",
    commit: { method: "photo_challenge", graceMinutes: 15, faultWeight: 1 },
    pendingChange: null,
    heldChanges: [],
    week: WEEK.map((date, i) => ({ date, mark: i === 3 ? "late" : i < 6 ? "kept" : "none" })),
    streak: 2,
    ...over,
  };
  // Nothing is held unless a test says otherwise.
  const inForce = { time: chosen.time, dueTime: chosen.time, ...chosen.commit };
  return { inForce, ...chosen, ...over };
};
const sleep = routine({
  id: "sleep",
  kind: "sleep",
  time: "23:00",
  leadMinutes: 30,
  level: "track",
  commit: { method: "web_activity", graceMinutes: 0, faultWeight: 1 },
});
const gym = routine({
  id: "c_gym",
  kind: "custom",
  name: "Exercise",
  time: "17:30",
  leadMinutes: 10,
  level: "off",
});

const wake = (over: Partial<Wake> = {}): Wake => ({
  challengeId: "c1",
  messageKey: "routine.wake_challenge.fingers",
  params: { n: 3 },
  expiresAt: "2026-11-27T23:40:00.000Z",
  state: "graded",
  grade: "pass",
  wakeAt: "2026-11-27T23:30:00.000Z",
  wakeTime: "2026-11-27T23:31:00.000Z",
  minutesLate: 1,
  onTime: true,
  ...over,
});

const fault = (over: Partial<FaultEntry> = {}): FaultEntry => ({
  id: "f1",
  type: "wake_late",
  occurredAt: "2026-11-06T23:45:00.000Z",
  signalRef: "s1",
  reasonRef: null,
  weightSnapshot: 1,
  points: 1,
  status: "final",
  outcome: "kept",
  faultDeadline: "2026-11-08T00:00:00.000Z",
  waiver: null,
  systemCause: null,
  block: {
    title: "Wake up",
    expectedAt: "2026-11-06T23:30:00.000Z",
    actualAt: null,
    spanSeconds: null,
  },
  weekFirstDay: "2026-11-02",
  ...over,
});

const data = (over: Partial<RoutinesData> = {}): RoutinesData => ({
  timeZone: ZONE,
  routines: [routine(), sleep, gym],
  wake: wake(),
  weekFaults: [],
  allFaults: [fault()],
  ...over,
});

const noop = () => {};
const actions = new Proxy({}, { get: () => noop });
function render(
  props: { data?: RoutinesData | null; ui?: Partial<RoutinesUi>; status?: string } = {},
  locale: "en" | "vi" = "en",
) {
  return renderToStaticMarkup(
    createElement(
      RoutinesView as never,
      {
        locale,
        status: props.status ?? "ready",
        data: props.data === undefined ? data() : props.data,
        ui: { ...IDLE_UI, ...props.ui },
        actions,
      } as never,
    ),
  );
}
/** The markup of one routine card. */
const card = (html: string, id: string) =>
  html.split(/(?=<section class="routine-card")/).find((s) => s.includes(`data-routine="${id}"`)) ??
  "";

describe("routines screen: title and add form", () => {
  it("has the heading and an add button that reports its state", () => {
    const html = render();
    expect(html).toMatch(/<h1[^>]*>Routines<\/h1>/);
    expect(html).toMatch(/aria-expanded="false"[^>]*>Add routine</);
    expect(render({}, "vi")).toContain("Thói quen</h1>");
    expect(html).not.toContain("simulate");
  });

  it("opens the form with a disabled save until name and time are set", () => {
    const html = render({ ui: { addOpen: true } });
    expect(html).toMatch(/aria-expanded="true"[^>]*>Close</);
    expect(html).toContain('placeholder="Example: Reading"');
    expect(html).toContain('type="time"');
    expect(html).toContain("Starting level");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save routine</);
    const ready = render({
      ui: { addOpen: true, addDraft: { name: "Reading", time: "20:00", level: "remind" } },
    });
    expect(ready).not.toMatch(/<button[^>]*disabled=""[^>]*>Save routine</);
  });
});

describe("routines screen: cards", () => {
  it("shows method, grace period and fault weight of a routine at commit", () => {
    const html = card(render(), "wake");
    expect(html).toContain(
      "Commit: on time I message you with a challenge and you send a photo. Later than 06:30 plus 15 minutes of grace records 1 fault points in that week.",
    );
    expect(html).toMatch(/aria-pressed="true"[^>]*>Commit</);
    expect(html).toContain('role="group" aria-label="Level"');
  });

  it.each([
    ["en", "Later than 13:30 plus 15 minutes of grace records 2 fault points in that week."],
    ["vi", "Quá hạn 13:30 cộng 15 phút ân hạn thì ghi 2 điểm lỗi vào tuần đó."],
  ] as const)("counts the grace of a meal from the window end (%s)", (locale, note) => {
    const commit = { method: "button", graceMinutes: 15, faultWeight: 2 } as const;
    const lunch = routine({
      id: "lunch",
      kind: "meal",
      time: "11:30",
      commit,
      inForce: { time: "11:30", dueTime: "13:30", ...commit },
    });
    const html = card(render({ data: data({ routines: [lunch] }) }, locale), "lunch");
    expect(html).toContain(">11:30<");
    expect(html).toContain(note);
  });

  it("words the other levels and adds the reminder only when not off", () => {
    const html = render();
    expect(card(html, "sleep")).toContain(
      "Track: on time I check whether the site is still active after this time. The result goes into the weekly review, no faults. Reminder 30 minutes before.",
    );
    expect(card(html, "c_gym")).toContain("Off. I do not remind or record anything.");
    expect(card(html, "c_gym")).not.toContain("Reminder 10");
  });

  it("names a starter by kind unless renamed, and a custom routine by its name", () => {
    const html = render();
    expect(card(html, "wake")).toContain(">Wake up<");
    expect(card(html, "c_gym")).toContain(">Exercise<");
    const renamed = render({ data: data({ routines: [routine({ name: "Early" })] }) });
    expect(card(renamed, "wake")).toContain(">Early<");
  });

  it("shows seven week chips in order, Mon to Sun in English and T2 to CN in Vietnamese", () => {
    const labels = (html: string) =>
      [
        ...card(html, "wake").matchAll(/data-mark="(\w+)"[^>]*><span aria-hidden="true">([^<]+)/g),
      ].map((m) => `${m[2]}:${m[1]}`);
    expect(labels(render())).toEqual([
      "Mon:kept",
      "Tue:kept",
      "Wed:kept",
      "Thu:late",
      "Fri:kept",
      "Sat:kept",
      "Sun:none",
    ]);
    expect(labels(render({}, "vi")).map((l) => l.split(":")[0])).toEqual([
      "T2",
      "T3",
      "T4",
      "T5",
      "T6",
      "T7",
      "CN",
    ]);
  });

  it("shows a pending lowering with the dashed target and cancel change", () => {
    const pending = routine({
      pendingChange: { to: "track", effectiveFrom: "2026-11-29T17:00:00.000Z" },
    });
    const html = card(render({ data: data({ routines: [pending] }) }), "wake");
    expect(html).toContain(
      "This week is still “Commit”. From Monday 30/11 it switches automatically to “Track”.",
    );
    expect(html).toContain(">Cancel change<");
    expect(html).toContain('role="status"');
    expect(html).toMatch(/data-pending="true"[^>]*>Track</);
    const vietnamese = card(render({ data: data({ routines: [pending] }) }, "vi"), "wake");
    expect(vietnamese).toContain("Từ thứ Hai 30/11");
  });

  it("asks for confirmation inside the card before Commit", () => {
    const html = card(render({ ui: { confirmId: "sleep" } }), "sleep");
    expect(html).toContain(en["routines.legend.commit"]);
    expect(html).toContain("0 minutes of grace, 1 fault points when late.");
    expect(html).toMatch(/<button[^>]*>Commit<\/button><button[^>]*>Cancel<\/button>/);
  });

  it("opens the edit panel with typed fields", () => {
    const sleepDraft = editDraftOf(sleep, "Go to bed");
    const html = card(render({ ui: { editId: "sleep", editDraft: sleepDraft } }), "sleep");
    expect(html).toMatch(/aria-expanded="true"[^>]*>Close</);
    expect(html.match(/type="number"/g)).toHaveLength(3);
    expect(html.match(/min="0"/g)).toHaveLength(3);
    expect(html).toContain('type="time"');
    expect(html).toContain('value="Go to bed"');
    // Bedtime is judged by web activity only (decision MW-749).
    expect(html).toContain("No more activity on the site");
    expect(html).not.toContain("Press the “Done” button");
    expect(html).not.toContain("Send a photo with a challenge");
    expect(html).toContain(">Done<");
    expect(html).toContain(">Delete routine<");
    expect(card(render(), "sleep")).not.toContain("Delete routine");
  });

  it("keeps a failed save visible in the card", () => {
    const html = card(render({ ui: { errorId: "wake" } }), "wake");
    expect(html).toContain('role="alert"');
    expect(html).toContain(en["routines.error.save"]);
  });
});

describe("held values of a committed routine", () => {
  const NEXT_WEEK = "2026-11-29T17:00:00.000Z"; // Monday 30/11, 00:00 in the user's zone
  const TOMORROW = "2026-11-27T17:00:00.000Z"; // Saturday 28/11
  const inForce = {
    time: "06:30",
    dueTime: "06:30",
    method: "photo_challenge" as const,
    graceMinutes: 15,
    faultWeight: 2,
  };
  /** Grace 15 to 30, weight 2 to 1, photo to button and 06:30 to 07:00, as far as listed. */
  const held = (heldChanges: RoutineView["heldChanges"], over: Partial<RoutineView> = {}) => {
    const has = (field: string) => heldChanges.some((c) => c.field === field);
    return routine({
      time: has("time") ? "07:00" : "06:30",
      commit: {
        method: has("method") ? "button" : "photo_challenge",
        graceMinutes: has("graceMinutes") ? 30 : 15,
        faultWeight: has("faultWeight") ? 1 : 2,
      },
      inForce,
      heldChanges,
      ...over,
    });
  };
  const show = (r: RoutineView, locale: "en" | "vi" = "en", ui: Partial<RoutinesUi> = {}) =>
    card(render({ data: data({ routines: [r] }), ui }, locale), "wake");
  const box = (html: string) =>
    [...html.matchAll(/<div class="routine-pending" role="status"><span>([^<]*)<\/span>/g)].map(
      (m) => m[1],
    );

  it("shows the value enforced now and the date the new one takes effect", () => {
    const grace = held([{ field: "graceMinutes", effectiveFrom: NEXT_WEEK }]);
    const html = show(grace);
    expect(html).toContain("plus 15 minutes of grace records 2 fault points");
    expect(box(html)).toEqual([
      "The earlier setting still applies. From Monday 30/11: grace period 30 min.",
    ]);
    expect(box(show(grace, "vi"))).toEqual([
      "Hiện vẫn áp dụng cài đặt cũ. Từ thứ Hai 30/11: ân hạn 30 phút.",
    ]);
    // A held box has nothing to cancel.
    expect(html).not.toContain(">Cancel change<");
  });

  it.each([
    ["faultWeight", "fault points when late: 1", "records 2 fault points"],
    ["method", "check-in with the “Done” button", "with a challenge and you send a photo"],
    ["time", "time 07:00", "Later than 06:30"],
  ] as const)("keeps %s on the earlier value", (field, change, note) => {
    const html = show(held([{ field, effectiveFrom: NEXT_WEEK }]));
    expect(html).toContain(note);
    expect(box(html)).toEqual([`The earlier setting still applies. From Monday 30/11: ${change}.`]);
  });

  it("keeps the header on the time in force", () => {
    const html = show(held([{ field: "time", effectiveFrom: TOMORROW }]));
    expect(html).toContain('<span class="routine-time">06:30</span>');
  });

  it("writes one sentence per effective day, earliest first", () => {
    const html = show(
      held([
        { field: "time", effectiveFrom: TOMORROW },
        { field: "graceMinutes", effectiveFrom: NEXT_WEEK },
        { field: "faultWeight", effectiveFrom: NEXT_WEEK },
      ]),
    );
    expect(box(html)).toEqual([
      "The earlier setting still applies. From Saturday 28/11: time 07:00. From Monday 30/11: grace period 30 min, fault points when late: 1.",
    ]);
    const reversed = show(
      held([
        { field: "time", effectiveFrom: NEXT_WEEK },
        { field: "graceMinutes", effectiveFrom: TOMORROW },
      ]),
    );
    expect(box(reversed)[0]).toMatch(/From Saturday 28\/11: grace.*From Monday 30\/11: time/);
  });

  it("dates the change in the user's time zone", () => {
    const r = held([{ field: "graceMinutes", effectiveFrom: NEXT_WEEK }]);
    const html = card(render({ data: data({ routines: [r], timeZone: "UTC" }) }), "wake");
    expect(box(html)[0]).toContain("From Sunday 29/11");
  });

  it("shows no box while nothing is held", () => {
    expect(box(show(routine()))).toEqual([]);
  });

  it("follows the box of a pending level", () => {
    const html = show(
      held([{ field: "graceMinutes", effectiveFrom: NEXT_WEEK }], {
        pendingChange: { to: "track", effectiveFrom: NEXT_WEEK },
      }),
    );
    expect(box(html)).toHaveLength(2);
    expect(box(html)[0]).toContain("This week is still");
    expect(box(html)[1]).toContain("grace period 30 min");
    expect(html.match(/>Cancel change</g)).toHaveLength(1);
  });

  it("keeps the chosen values in the edit panel and saves no held field", () => {
    const r = held(
      (["time", "method", "graceMinutes", "faultWeight"] as const).map((field) => ({
        field,
        effectiveFrom: NEXT_WEEK,
      })),
    );
    const draft = editDraftOf(r, "Wake up");
    expect(draft).toMatchObject({ time: "07:00", method: "button", grace: "30", weight: "1" });
    expect(editRequest(r, "Wake up", draft)).toEqual({});
    expect(editRequest(r, "Wake up", { ...draft, name: "Early" })).toEqual({ name: "Early" });
    const html = show(r, "en", { editId: "wake", editDraft: draft });
    expect(html).toContain('value="30"');
  });

  it("confirms Commit with the values in force and says later loosening waits", () => {
    const r = held([{ field: "graceMinutes", effectiveFrom: NEXT_WEEK }], { level: "track" });
    const html = show(r, "en", { confirmId: "wake" });
    expect(html).toContain("15 minutes of grace, 2 fault points when late.");
    expect(html).toContain(
      "Once committed, loosening (longer grace, fewer fault points, a later time or an easier check-in method) applies only from next week.",
    );
    const vietnamese = show(r, "vi", { confirmId: "wake" });
    expect(vietnamese).toContain("chỉ có hiệu lực từ tuần sau");
    const consent = show(r, "en", { confirmId: "wake", consent: { errorKey: null } });
    expect(consent).toContain(en["routines.confirm.loosening"]);
  });
});

describe("check-in methods of the edit panel", () => {
  const buttonCommit = { method: "button", graceMinutes: 15, faultWeight: 1 } as const;
  const lunch = routine({ id: "lunch", kind: "meal" });
  const staleWake = routine({
    commit: { method: "web_activity", graceMinutes: 15, faultWeight: 1 },
  });
  const panel = (r: RoutineView, locale: "en" | "vi") =>
    card(
      render(
        { data: data({ routines: [r] }), ui: { editId: r.id, editDraft: editDraftOf(r, "Name") } },
        locale,
      ),
      r.id,
    );
  const offered = (html: string) => [...html.matchAll(/<option value="(\w+)"[^>]*>([^<]*)</g)];

  it.each([
    ["wake", routine(), ["button", "photo_challenge"]],
    ["sleep", sleep, ["web_activity"]],
    ["lunch", { ...lunch, commit: buttonCommit }, ["button"]],
    ["c_gym", { ...gym, commit: buttonCommit }, ["button"]],
  ] as const)("offers the accepted methods of %s in artboard order", (id, r, methods) => {
    expect(checkinMethodsFor(id, r.commit.method)).toEqual(methods);
    for (const [locale, messages] of [
      ["en", en],
      ["vi", vi],
    ] as const) {
      const options = offered(panel(r, locale));
      expect(options.map((o) => o[1])).toEqual(methods);
      expect(options.map((o) => o[2])).toEqual(
        methods.map((m) => messages[`routines.method.${m}`].replaceAll('"', "&quot;")),
      );
    }
  });

  it("shows the photo method for a stored web activity on wake-up", () => {
    expect(editDraftOf(staleWake, "Wake up").method).toBe("photo_challenge");
    expect(panel(staleWake, "en")).toMatch(/<option value="photo_challenge" selected=""/);
  });

  it("repairs the stored method on save", () => {
    const draft = editDraftOf(staleWake, "Wake up");
    expect(editRequest(staleWake, "Wake up", draft)).toEqual({
      commit: { method: "photo_challenge" },
    });
  });

  it("changes nothing for an untouched valid wake-up", () => {
    const valid = routine();
    expect(editRequest(valid, "Wake up", editDraftOf(valid, "Wake up"))).toEqual({});
  });

  it("keeps a stored web activity on other routines", () => {
    expect(editDraftOf(sleep, "Go to bed").method).toBe("web_activity");
  });

  // Stored before the service refused them (decision MW-749): kept on offer beside the judged one.
  it.each([
    ["a meal", "lunch", "photo_challenge", ["button", "photo_challenge"]],
    ["a user routine", "c_gym", "photo_challenge", ["button", "photo_challenge"]],
    ["bedtime", "sleep", "button", ["button", "web_activity"]],
    ["bedtime", "sleep", "photo_challenge", ["photo_challenge", "web_activity"]],
  ] as const)(
    "offers the stored method of %s (%s, %s) and the judged one",
    (_, id, method, all) => {
      const r = routine({ id, commit: { method, graceMinutes: 15, faultWeight: 1 } });
      expect(checkinMethodsFor(id, method)).toEqual(all);
      expect(editDraftOf(r, "Name").method).toBe(method);
      expect(editRequest(r, "Name", editDraftOf(r, "Name"))).toEqual({});
    },
  );

  const stored = { method: "web_activity", graceMinutes: 15, faultWeight: 1 } as const;

  describe.each([
    ["a meal", routine({ id: "lunch", kind: "meal", commit: stored })],
    ["a user routine", routine({ id: "c_gym", kind: "custom", name: "Name", commit: stored })],
  ])("a stored web activity on %s", (_, r) => {
    const draft = editDraftOf(r, "Name");

    it.each([
      ["en", en],
      ["vi", vi],
    ] as const)("is shown selected among two options in %s", (locale, messages) => {
      const html = panel(r, locale);
      expect(offered(html).map((o) => o[1])).toEqual(["button", "web_activity"]);
      const label = messages["routines.method.web_activity"].replaceAll('"', "&quot;");
      expect(html).toContain(`<option value="web_activity" selected="">${label}<`);
    });

    it("stays on offer while the draft holds another method", () => {
      const ui = { editId: r.id, editDraft: { ...draft, method: "button" } };
      const html = card(render({ data: data({ routines: [r] }), ui }), r.id);
      expect(offered(html).map((o) => o[1])).toContain("web_activity");
    });

    it("is not changed by an untouched or unrelated save", () => {
      expect(draft.method).toBe("web_activity");
      expect(editRequest(r, "Name", draft)).toEqual({});
      expect(editRequest(r, "Name", { ...draft, grace: "20" })).toEqual({
        commit: { graceMinutes: 20 },
      });
      expect(editRequest(r, "Name", { ...draft, name: "Other", time: "07:00", lead: "5" })).toEqual(
        { name: "Other", time: "07:00", leadMinutes: 5 },
      );
    });

    it("is replaced only when the user picks another method", () => {
      expect(editRequest(r, "Name", { ...draft, method: "button" })).toEqual({
        commit: { method: "button" },
      });
    });

    it("is gone once the reloaded routine holds the new method", () => {
      const saved = { ...r, commit: { ...r.commit, method: "button" as const } };
      expect(offered(panel(saved, "en")).map((o) => o[1])).toEqual(["button"]);
    });
  });
});

describe("routines screen: morning banner", () => {
  it("shows the prompt, the confirmed line and the chip", () => {
    const html = render();
    expect(html).toContain("Take a photo holding up 3 fingers");
    expect(html).toContain("Confirmed at 06:31 · on time · photo deleted after grading");
    expect(html).toContain(">Awake<");
    expect(html).not.toMatch(/<button[^>]*>Awake</);
    expect(html).toContain("routines-banner-chip");
  });

  it("says late when the pass came after the grace", () => {
    expect(render({ data: data({ wake: wake({ onTime: false }) }) })).toContain(
      "Confirmed at 06:31 · late · photo deleted after grading",
    );
  });

  it.each([
    ["sent", null],
    ["received", null],
  ] as const)("shows the expiry and no chip while %s", (state, grade) => {
    const html = render({
      data: data({ wake: wake({ state, grade, wakeTime: null, onTime: null }) }),
    });
    expect(html).toContain("06:40");
    expect(html).not.toContain("routines-banner-chip");
  });

  it.each(["fail", "unclear"] as const)("shows not confirmed after a %s grade", (grade) => {
    const html = render({
      data: data({ wake: wake({ grade, wakeTime: null, onTime: null }) }),
    });
    expect(html).toContain(en["routines.banner.not_confirmed"]);
    expect(html).not.toContain("Confirmed at");
  });

  it("is hidden without a challenge or when wake-up is below commit", () => {
    expect(render({ data: data({ wake: null }) })).not.toContain("routines-banner");
    const below = data({ routines: [routine({ level: "track" }), sleep] });
    expect(render({ data: below })).not.toContain("routines-banner");
  });
});

describe("routines screen: legend, help and faults", () => {
  it("has four legend cards and the help paragraph", () => {
    const html = render();
    expect(html.match(/class="routines-legend-card"/g)).toHaveLength(4);
    expect(html).toContain(en["routines.help"]);
  });

  it("sums this week and names the newest earlier week with a routine fault", () => {
    const html = render();
    expect(html).toContain(
      "This week: 0 fault points from routines. The week of 02 – 08/11 has 1 fault: no wake-up photo on Saturday 07/11 (1 point).",
    );
    expect(html).toContain('href="/budget?tab=penalties"');
    expect(render({}, "vi")).toContain(
      "Tuần 02 – 08/11 có 1 lỗi: không chụp ảnh thức dậy thứ Bảy 07/11 (1 điểm).",
    );
  });

  it("ignores other fault types, waived faults and older weeks", () => {
    const summary = faultSummary(
      data({
        weekFaults: [
          fault({ id: "a", weekFirstDay: "2026-11-23", points: 2 }),
          fault({ id: "b", type: "tab_away", weekFirstDay: "2026-11-23", points: 5 }),
        ],
        allFaults: [
          fault({ id: "a", weekFirstDay: "2026-11-23", points: 2 }),
          fault({ id: "w", weekFirstDay: "2026-11-16", points: 0, outcome: "waived_system" }),
          fault({ id: "t", weekFirstDay: "2026-11-09", type: "tab_away" }),
          fault({ id: "n" }),
          fault({ id: "o", weekFirstDay: "2026-10-19", type: "bedtime_missed" }),
        ],
      }),
    );
    expect(summary.weekPoints).toBe(2);
    expect(summary.earlier?.firstDay).toBe("2026-11-02");
    expect(summary.earlier?.faults.map((f) => f.id)).toEqual(["n"]);
  });

  it("omits the second sentence without an earlier fault, and both when the read failed", () => {
    const none = render({ data: data({ allFaults: [] }) });
    expect(none).toContain("This week: 0 fault points from routines.");
    expect(none).not.toContain("The week of");
    const failed = render({ data: data({ weekFaults: null, allFaults: null }) });
    expect(failed).not.toContain("This week:");
    expect(failed).toContain(en["routines.faults.open"]);
  });
});

describe("routines screen: states", () => {
  it("has loading, empty and error states; adding stays possible when empty", () => {
    expect(render({ status: "loading", data: null })).toContain(en["routines.loading"]);
    const empty = render({ status: "empty", data: data({ routines: [], wake: null }) });
    expect(empty).toContain(en["routines.empty"]);
    expect(empty).toContain(">Add routine<");
    const error = render({ status: "error", data: null }, "vi");
    expect(error).toContain(vi["routines.error"]);
    expect(error).toContain(vi["routines.retry"]);
  });
});

describe("level choice", () => {
  const pending = { to: "track" as const, effectiveFrom: "2026-11-29T17:00:00.000Z" };
  it.each([
    ["same level", "commit", null, "commit", { type: "none" }],
    ["cancel the pending lowering", "commit", pending, "commit", { type: "cancel" }],
    ["the pending target again", "commit", pending, "track", { type: "none" }],
    ["another lowering", "commit", pending, "off", { type: "change", from: "commit", to: "off" }],
    ["raise to commit", "track", null, "commit", { type: "confirm" }],
    ["raise below commit", "off", null, "track", { type: "change", from: "off", to: "track" }],
    ["lower from commit", "commit", null, "track", { type: "change", from: "commit", to: "track" }],
  ] as const)("%s", (_name, level, pendingChange, to, expected) => {
    expect(pickLevel(routine({ level, pendingChange }), to)).toEqual(expected);
  });
});

describe("checks before saving", () => {
  it.each([
    ["", "20:00", null],
    ["  ", "20:00", null],
    ["Reading", "", null],
    [" Reading ", "20:00", { name: "Reading", time: "20:00", level: "track" }],
  ] as const)("add form %j at %j", (name, time, expected) => {
    expect(addRequest({ name, time, level: "track" })).toEqual(expected);
  });

  const draft = editDraftOf(sleep, "Go to bed");
  it.each([
    ["nothing changed", {}, {}],
    ["name", { name: "Sleep early" }, { name: "Sleep early" }],
    ["time and lead", { time: "22:45", lead: "15" }, { time: "22:45", leadMinutes: 15 }],
    ["grace only", { grace: "5" }, { commit: { graceMinutes: 5 } }],
    [
      "method and weight",
      { method: "button", weight: "2" },
      { commit: { method: "button", faultWeight: 2 } },
    ],
    ["empty name", { name: " " }, null],
    ["negative number", { grace: "-1" }, null],
    ["fraction", { lead: "1.5" }, null],
    ["empty number", { weight: "" }, null],
    ["empty time", { time: "" }, null],
  ] as const)("edit: %s", (_name, change, expected) => {
    expect(editRequest(sleep, "Go to bed", { ...draft, ...change })).toEqual(expected);
  });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (value: unknown) => json({ ok: true, data: value });

describe("loading", () => {
  const routes = (routines: RoutineView[], seen: string[] = []) =>
    (async (url: string) => {
      seen.push(url);
      if (url === "/api/routines") return ok({ today: "2026-11-28", routines });
      if (url === "/api/wake/today") return ok({ wake: wake() });
      if (url === "/api/settings") return ok({ values: { "calendar.time_zone": ZONE } });
      if (url.startsWith("/api/faults")) return ok({ faults: [fault()], nextCursor: null });
      return json({}, 404);
    }) as never;

  it("reads the routes, asking for this week's faults by its first day", async () => {
    const seen: string[] = [];
    const res = await loadRoutinesScreen(routes([routine()], seen));
    expect(res.status).toBe("ready");
    if (res.status === "error") return;
    expect(res.data.timeZone).toBe(ZONE);
    expect(res.data.wake?.challengeId).toBe("c1");
    expect(seen).toContain("/api/faults?limit=50&week=2026-11-23");
    expect(seen).toContain("/api/faults?limit=50");
  });

  it("is empty without routines and an error when they cannot be read", async () => {
    expect((await loadRoutinesScreen(routes([]))).status).toBe("empty");
    expect((await loadRoutinesScreen((async () => json({}, 502)) as never)).status).toBe("error");
  });

  it("keeps the cards when the banner or the faults cannot be read", async () => {
    const res = await loadRoutinesScreen((async (url: string) =>
      url === "/api/routines"
        ? ok({ today: "2026-11-28", routines: [routine()] })
        : json({}, 502)) as never);
    expect(res.status).toBe("ready");
    if (res.status === "error") return;
    expect(res.data).toMatchObject({ wake: null, weekFaults: null, allFaults: null });
  });
});

describe("writes", () => {
  const record = () => {
    const calls: [string, string | undefined, unknown][] = [];
    const doFetch = (async (url: string, init?: RequestInit) => {
      calls.push([url, init?.method, init?.body ? JSON.parse(String(init.body)) : undefined]);
      return json({}, 500);
    }) as never;
    return { calls, doFetch };
  };

  it("uses the routine routes and never writes a setting", async () => {
    const { calls, doFetch } = record();
    await createRoutine({ name: "Reading", time: "20:00", level: "commit" }, doFetch);
    await updateRoutine("wake", { time: "06:00" }, doFetch);
    await deleteRoutine("wake", doFetch);
    await changeLevel("wake", "commit", "track", doFetch);
    await cancelLevelChange("wake", doFetch);
    expect(calls).toEqual([
      ["/api/routines", "POST", { name: "Reading", time: "20:00", level: "commit" }],
      ["/api/routines/wake", "PUT", { time: "06:00" }],
      ["/api/routines/wake", "DELETE", undefined],
      ["/api/routines/level-changes", "POST", { routineId: "wake", from: "commit", to: "track" }],
      ["/api/routines/level-changes/wake", "DELETE", undefined],
    ]);
  });

  it("tells the refusal of an unjudged method apart and words it in both locales", async () => {
    const refusal = async () =>
      json({ ok: false, error: { code: "schedule.method_not_allowed", message: "no" } }, 400);
    const doFetch = refusal as never;
    expect(await updateRoutine("lunch", { time: "12:00" }, doFetch)).toBe("method_not_allowed");
    expect(await changeLevel("lunch", "track", "commit", doFetch)).toBe("method_not_allowed");
    for (const [locale, messages] of [
      ["en", en],
      ["vi", vi],
    ] as const) {
      const key = "routines.error.method_not_allowed";
      const ui = { errorId: "wake", errorKey: key };
      const html = card(render({ ui }, locale), "wake");
      expect(html).toContain(messages[key]);
      expect(html).not.toContain(messages["routines.error.save"]);
    }
  });

  it("answers false on a refusal and true on the contract answer", async () => {
    const { doFetch } = record();
    expect(await deleteRoutine("wake", doFetch)).toBe(false);
    expect(
      await deleteRoutine("wake", (async () =>
        ok({ deleted: true, pendingChange: null })) as never),
    ).toBe(true);
  });
});

describe("routines locales, layout and nav", () => {
  it("has the same routines and challenge keys in both locales", () => {
    const keys = (c: Record<string, string>) =>
      Object.keys(c).filter((k) => /^(routines|routine\.wake_challenge)\./.test(k));
    expect(keys(vi)).toEqual(keys(en));
    for (const k of ["fingers", "sink", "object"]) {
      expect(en).toHaveProperty([`routine.wake_challenge.${k}`]);
    }
    expect(Object.keys(en).filter((k) => k.startsWith("sleep.") || k === "nav.sleep")).toEqual([]);
  });

  it("has one routines page in the navigation", () => {
    const item = NAV_ITEMS.filter((n) => n.href.startsWith("/routines"));
    expect(item.map((n) => n.href)).toEqual(["/routines"]);
  });

  it("never scrolls sideways", () => {
    const css = readFileSync(new URL("../app/routines.css", import.meta.url), "utf8");
    expect(css).toContain("repeat(auto-fit, minmax(min(300px, 100%), 1fr))");
    expect(css).toContain("repeat(auto-fit, minmax(170px, 1fr))");
    expect(css).toMatch(/\.routine-levels\s*\{[^}]*minmax\(0, 1fr\)/);
    expect(css).toMatch(/\.routine-week\s*\{[^}]*/);
  });
});
