import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import en from "../locales/en.json";
import viText from "../locales/vi.json";
import { TimetableView, type TimetableViewProps } from "../components/timetable-view";
import { showsCompanion } from "../lib/companion";
import { areaForRoute, NAV_ITEMS } from "../lib/nav";
import {
  cancelPending,
  deleteRow,
  exportSheet,
  formOf,
  loadDayOffs,
  loadLastExport,
  loadRows,
  loadSheetsLink,
  newDraft,
  openRow,
  parseSheetTab,
  problemLines,
  saveBody,
  saveRow,
  setDayOff,
  summaryOf,
  type TimetableRow,
} from "../lib/timetable";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fake = (status: number, body: unknown) => vi.fn(async () => json(status, body));
const root = fileURLToPath(new URL("..", import.meta.url));

const id = (n: number) => `${n}1111111-1111-4111-8111-111111111111`;
const row = (n: number, over: Partial<TimetableRow> = {}): TimetableRow => ({
  id: id(n),
  start: "09:00",
  end: "10:30",
  name: `Block ${n}`,
  type: "task",
  displayType: "work",
  monitored: false,
  repeatDays: ["monday", "tuesday"],
  locked: true,
  pendingChange: null,
  ...over,
});

describe("request body (Q-AJ)", () => {
  it("sends routine_block for routine and rest, task for work and study", () => {
    const kinds = { routine: "routine_block", rest: "routine_block", work: "task", study: "task" };
    for (const [displayType, type] of Object.entries(kinds)) {
      const form = { ...newDraft(), displayType: displayType as never };
      expect(saveBody(form).type, displayType).toBe(type);
      expect(saveBody(form).displayType).toBe(displayType);
    }
  });
  it("keeps the stored type on an edit unless the choice crosses kinds", () => {
    const odd = row(1, { type: "task", displayType: "routine" });
    expect(saveBody({ ...formOf(odd), displayType: "rest" }, odd).type).toBe("task");
    expect(saveBody({ ...formOf(odd), displayType: "work" }, odd).type).toBe("task");
    const routine = row(2, { type: "routine_block", displayType: "routine" });
    expect(saveBody({ ...formOf(routine), displayType: "rest" }, routine).type).toBe(
      "routine_block",
    );
    expect(saveBody({ ...formOf(routine), displayType: "study" }, routine).type).toBe("task");
  });
  it("starts a draft as drawn", () => {
    expect(newDraft()).toEqual({
      start: "",
      end: "",
      name: "",
      displayType: "work",
      monitored: false,
      repeatDays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
    });
  });
});

describe("routes", () => {
  it("reads the rows, the day-off flags, the Google link and the last export", async () => {
    const rows = fake(200, { ok: true, data: { rows: [row(2), row(1, { start: "06:30" })] } });
    const res = await loadRows(rows);
    expect(res.status === "ready" && res.data.map((r) => r.start)).toEqual(["06:30", "09:00"]);
    expect(rows).toHaveBeenCalledWith("/api/timetable-rows", expect.anything());

    const days = fake(200, {
      ok: true,
      data: {
        from: "2026-11-23",
        to: "2026-11-29",
        days: [
          { date: "2026-11-28", dayOff: true, outcome: "nothing_yet", blocks: [] },
          { date: "2026-11-29", dayOff: false, outcome: "nothing_yet", blocks: [] },
        ],
      },
    });
    expect(await loadDayOffs("2026-11-23", "2026-11-29", days)).toEqual({
      status: "ready",
      data: ["2026-11-28"],
    });
    expect(days).toHaveBeenCalledWith(
      "/api/timetable-rows/days?from=2026-11-23&to=2026-11-29",
      expect.anything(),
    );

    const link = (state: string) =>
      fake(200, {
        ok: true,
        data: {
          links: [{ target: "sheets", state, lastSyncedAt: null, maskTitles: false }],
        },
      });
    expect(await loadSheetsLink(link("ready"))).toBe("ready");
    expect(await loadSheetsLink(link("unlinked"))).toBe("not_linked");
    expect(await loadSheetsLink(fake(500, {}))).toBe("unknown");

    const last = fake(200, { ok: true, data: { export: null } });
    expect(await loadLastExport(last)).toBeNull();
    expect(last).toHaveBeenCalledWith("/api/sync/export?kind=timetable", expect.anything());
  });

  it("fails the rows read on an answer outside the contract", async () => {
    expect((await loadRows(fake(200, { ok: true, data: {} }))).status).toBe("error");
    expect((await loadRows(fake(500, {}))).status).toBe("error");
  });

  it("opens, saves, creates, deletes and cancels on the right routes", async () => {
    const saved = fake(200, { ok: true, data: { row: row(1) } });
    await openRow(id(1), saved);
    expect(saved).toHaveBeenLastCalledWith(`/api/timetable-rows/${id(1)}/open`, { method: "POST" });
    await saveRow(id(1), saveBody(formOf(row(1))), saved);
    expect(saved).toHaveBeenLastCalledWith(
      `/api/timetable-rows/${id(1)}`,
      expect.objectContaining({ method: "PUT" }),
    );
    await saveRow(null, saveBody(newDraft()), saved);
    expect(saved).toHaveBeenLastCalledWith(
      "/api/timetable-rows",
      expect.objectContaining({ method: "POST" }),
    );
    await cancelPending(id(1), saved);
    expect(saved).toHaveBeenLastCalledWith(`/api/timetable-rows/${id(1)}/cancel-pending`, {
      method: "POST",
    });
    const gone = fake(200, { ok: true, data: { row: null } });
    expect(await deleteRow(id(1), gone)).toEqual({ ok: true, row: null });
    expect(gone).toHaveBeenLastCalledWith(`/api/timetable-rows/${id(1)}`, { method: "DELETE" });
  });

  it("returns the problems of a refused save, and fails on any other refusal", async () => {
    const details = [{ code: "overlap", field: "start", day: "monday", otherRowId: id(2) }];
    const refused = fake(422, { ok: false, error: { code: "schedule.row_invalid", details } });
    expect(await saveRow(id(1), saveBody(formOf(row(1))), refused)).toEqual({
      status: "invalid",
      problems: details,
    });
    const locked = fake(409, { ok: false, error: { code: "schedule.row_locked" } });
    expect(await saveRow(id(1), saveBody(formOf(row(1))), locked)).toEqual({ status: "failed" });
  });

  it("marks and unmarks a day off", async () => {
    const f = fake(200, { ok: true, data: { dates: ["2026-11-29"] } });
    expect(await setDayOff("2026-11-29", true, f)).toEqual(["2026-11-29"]);
    expect(f).toHaveBeenLastCalledWith(
      "/api/days-off",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ date: "2026-11-29" }) }),
    );
    await setDayOff("2026-11-29", false, f);
    expect(f).toHaveBeenLastCalledWith("/api/days-off/2026-11-29", { method: "DELETE" });
    expect(await setDayOff("2026-11-29", true, fake(422, {}))).toBeNull();
  });

  it("exports the timetable and names the refusals", async () => {
    const data = {
      kind: "timetable",
      url: "https://docs.google.com/spreadsheets/d/x",
      exportedAt: "2026-11-28T02:40:00.000Z",
    };
    const ok = fake(200, { ok: true, data: { export: data } });
    expect(await exportSheet(ok)).toEqual({ ok: true, export: data });
    expect(ok).toHaveBeenCalledWith(
      "/api/sync/export",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ kind: "timetable" }) }),
    );
    expect(await exportSheet(fake(409, {}))).toEqual({ ok: false, reason: "not_linked" });
    expect(await exportSheet(fake(502, {}))).toEqual({ ok: false, reason: "failed" });
  });
});

describe("problem lines", () => {
  const rows = [row(1, { name: "Deep work" }), row(2, { name: "Lunch" })];
  it("groups overlaps with one row into a line on the start field", () => {
    const lines = problemLines(
      [
        {
          rowKey: id(1),
          name: "Deep work",
          problems: [
            { code: "overlap", field: "start", day: "tuesday", otherRowId: id(2) },
            { code: "overlap", field: "start", day: "monday", otherRowId: id(2) },
          ],
        },
      ],
      rows,
    );
    expect(lines).toEqual([
      {
        rowKey: id(1),
        field: "start",
        key: "timetable.problem.overlap",
        name: "Deep work",
        other: "Lunch",
        days: ["monday", "tuesday"],
      },
    ]);
  });
  it("names missing fields once and points at them", () => {
    const lines = problemLines(
      [
        {
          rowKey: "draft-1",
          name: "",
          problems: [
            { code: "required", field: "start" },
            { code: "required", field: "end" },
            { code: "required", field: "name" },
            { code: "required", field: "repeatDays" },
          ],
        },
        { rowKey: id(2), name: "Lunch", problems: [{ code: "end_before_start", field: "end" }] },
      ],
      rows,
    );
    expect(lines.map((l) => [l.key, l.field])).toEqual([
      ["timetable.problem.missing_time", "start"],
      ["timetable.problem.no_name", "name"],
      ["timetable.problem.no_days", "repeatDays"],
      ["timetable.problem.end_before_start", "end"],
    ]);
  });
});

describe("summary and tabs", () => {
  it("adds the monitored minutes of every repeat day", () => {
    const rows = [
      row(1, { monitored: true, repeatDays: ["monday", "tuesday", "wednesday"] }),
      row(2),
    ];
    expect(summaryOf(rows)).toEqual({ blocks: 2, monitored: 1, hours: 4, minutes: 30 });
  });
  it("defaults to the blocks tab", () => {
    expect(parseSheetTab(undefined)).toBe("blocks");
    expect(parseSheetTab("week")).toBe("week");
    expect(parseSheetTab("x")).toBe("blocks");
  });
});

const noop = () => {};
const base: TimetableViewProps = {
  locale: "en",
  status: "ready",
  tab: "blocks",
  rows: [
    row(1, { name: "Deep work", monitored: true }),
    row(2, { name: "Lunch", start: "12:00", end: "13:00", displayType: "routine" }),
  ],
  drafts: [],
  edits: {},
  lines: [],
  today: "2026-11-28",
  weekStartDay: "monday",
  timeZone: "Asia/Ho_Chi_Minh",
  monitoring: { hasCamera: true, supervision: "full" },
  dayOffs: { status: "ready", data: [] },
  link: "ready",
  lastExport: null,
  exportError: null,
  busy: null,
  saveFailed: false,
  dayFailed: false,
  onTab: noop,
  onRetry: noop,
  onEdit: noop,
  onChange: noop,
  onLock: noop,
  onDelete: noop,
  onCancelPending: noop,
  onAdd: noop,
  onFocusField: noop,
  onDayOff: noop,
  onExport: noop,
};
const render = (over: Partial<TimetableViewProps> = {}) =>
  renderToStaticMarkup(createElement(TimetableView, { ...base, ...over }));
const tag = (html: string, pattern: RegExp) => html.match(pattern)?.[0] ?? "";

describe("TimetableView blocks tab", () => {
  it("shows the valid line, the header, locked rows and the summary", () => {
    const html = render();
    expect(html).toContain('href="/schedule"');
    expect(html).toContain(en["timetable.title"]);
    expect(html).toContain(en["timetable.problems.valid"]);
    for (const col of ["start", "end", "name", "type", "monitoring", "repeats"] as const)
      expect(html).toContain(en[`timetable.col.${col}`]);
    expect(tag(html, /<input[^>]*value="09:00"[^>]*>/)).toContain("disabled");
    expect(html).toContain("2 blocks · 1 monitored block · 3 h 0 min monitored per week");
    expect(html).toContain("Camera, on device");
  });
  it("says No camera without a camera or full supervision", () => {
    expect(render({ monitoring: { hasCamera: false, supervision: "full" } })).toContain(
      ">No camera<",
    );
    expect(render({ monitoring: { hasCamera: true, supervision: "light" } })).toContain(
      ">No camera<",
    );
  });
  it("runs the day toggles from the week start day", () => {
    const html = render({ weekStartDay: "sunday" });
    expect(html.indexOf(">Sun<")).toBeLessThan(html.indexOf(">Mon<"));
  });
  it("keeps an open row with the typed values and links the overlap to its start field", () => {
    const html = render({
      rows: [row(1, { name: "Deep work", locked: false }), row(2, { name: "Lunch" })],
      edits: { [id(1)]: { ...formOf(row(1)), name: "Deep work", start: "12:30" } },
      lines: [
        {
          rowKey: id(1),
          field: "start",
          key: "timetable.problem.overlap",
          name: "Deep work",
          other: "Lunch",
          days: ["monday"],
        },
      ],
    });
    expect(html).toContain("1 thing to fix.");
    expect(html).toContain("“Deep work” and “Lunch” overlap on Mon.");
    const link = tag(html, /<button[^>]*aria-controls="tt-[^"]*"[^>]*>/);
    const target = link.match(/aria-controls="([^"]*)"/)?.[1] ?? "none";
    expect(tag(html, new RegExp(`<input[^>]*id="${target}"[^>]*>`))).toContain('value="12:30"');
  });
  it("shows a pending loosening and a pending removal with Cancel change", () => {
    const pending = {
      start: "09:00",
      end: "10:00",
      monitored: false,
      repeatDays: ["monday" as const],
      effectiveFrom: "2026-11-29T17:00:00.000Z",
      effectiveDate: "2026-11-30",
    };
    const html = render({ rows: [row(1, { monitored: true, pendingChange: pending })] });
    expect(html).toContain("From Mon 30/11: 09:00 – 10:00, Not monitored");
    expect(html).toContain(en["timetable.pending.cancel"]);
    expect(render({ rows: [row(1, { pendingChange: { ...pending, removal: true } })] })).toContain(
      "Removed from Mon 30/11",
    );
  });
  it("shows the empty state under the header with Add block", () => {
    const html = render({ rows: [] });
    expect(html).toContain(en["timetable.state.empty"]);
    expect(html).toContain(en["timetable.col.start"]);
    expect(html).toContain(en["timetable.add"]);
  });
  it("alerts a failed save", () => {
    expect(render({ saveFailed: true })).toContain(en["timetable.save.failed"]);
  });
});

describe("TimetableView export card", () => {
  const button = (html: string) =>
    tag(html, /<button[^>]*class="[^"]*timetable-export-button[^>]*>/);
  it("is disabled while problems remain and when not linked", () => {
    const blocked = render({
      lines: [{ rowKey: id(1), field: "name", key: "timetable.problem.no_name" }],
    });
    expect(button(blocked)).toContain("disabled");
    expect(blocked).toContain(en["timetable.export.note_blocked"]);
    const unlinked = render({ link: "not_linked" });
    expect(button(unlinked)).toContain("disabled");
    expect(unlinked).toContain(en["timetable.export.not_linked"]);
    expect(unlinked).toContain('href="/schedule/calendar"');
    expect(button(render())).not.toContain("disabled");
  });
  it("after an export says when, offers Export again and opens the sheet in a new tab", () => {
    const html = render({
      lastExport: {
        kind: "timetable",
        url: "https://docs.google.com/spreadsheets/d/x",
        exportedAt: "2026-11-28T02:40:00.000Z",
      },
    });
    expect(html).toContain(en["timetable.export.again"]);
    expect(html).toContain("09:40");
    expect(tag(html, /<a[^>]*docs\.google\.com[^>]*>/)).toContain('target="_blank"');
  });
  it("warns once on a failed export", () => {
    expect(render({ exportError: "failed" })).toContain(en["timetable.export.failed"]);
  });
});

describe("TimetableView week tab", () => {
  const html = () => render({ tab: "week", dayOffs: { status: "ready", data: ["2026-11-29"] } });
  it("only marks days off", () => {
    const out = html();
    const panel = out.slice(out.indexOf('role="tabpanel"'));
    expect(panel).not.toMatch(/<(input|select|textarea)/);
    const buttons = panel.match(/<button[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(7);
    expect(buttons.filter((b) => b.includes("disabled"))).toHaveLength(5);
    expect(panel).toContain(en["timetable.week.past"]);
    expect(panel).toContain(en["timetable.week.set_off"]);
    expect(panel).toContain(en["timetable.week.remove_off"]);
  });
  it("heads the week and counts the blocks per day", () => {
    const out = html();
    expect(out).toContain("Week of 23 – 29 November");
    expect(out).toContain("2 blocks");
    expect(out).toContain("Blocks on Mon, scroll to see more");
  });
});

describe("states, locales and layout", () => {
  it("has loading and retryable error states", () => {
    expect(render({ status: "loading" })).toContain(en["timetable.state.loading"]);
    const error = render({ status: "error" });
    expect(error).toContain(en["timetable.state.error"]);
    expect(error).toContain(en["timetable.state.retry"]);
  });
  it("renders in Vietnamese and keeps both catalogs in step", () => {
    expect(render({ locale: "vi" })).toContain(viText["timetable.title"]);
    const keys = (c: object) => Object.keys(c).filter((k) => k.startsWith("timetable."));
    expect(keys(viText).sort()).toEqual(keys(en).sort());
  });
  it("scrolls the table and the week inside their cards, never the page", () => {
    const css = readFileSync(`${root}/app/timetable.css`, "utf8");
    for (const name of ["table", "week-scroll"])
      expect(css).toMatch(new RegExp(`\\.timetable-${name} \\{[^}]*overflow[^}]*auto`));
    expect(css).toMatch(/\.timetable \{[^}]*min-width: 0/);
    expect(css).toMatch(/\.timetable \.mw-tabpanel[^{]*\{[^}]*min-width: 0/);
  });
  it("keeps the page margin single and leaves the shared states alone", () => {
    const css = readFileSync(`${root}/app/timetable.css`, "utf8");
    expect(css).toMatch(/> \.shell-content \{[^}]*padding: 16px 0 40px;/);
    expect(css).not.toContain("div:last-child");
    expect(css).toMatch(/\.timetable-title \{[^}]*font-size: 28px;\s*font-weight: 700;/);
    expect(render()).toContain('class="timetable-tabs"');
    expect(render({ status: "error" })).not.toContain("timetable-tabs");
  });
  it("has no companion and replaces the old sheet page", () => {
    expect(showsCompanion("/schedule/timetable")).toBe(false);
    expect(areaForRoute("/schedule/timetable")).toBe("schedule");
    expect(NAV_ITEMS.find((i) => i.labelKey === "nav.sheet")?.href).toBe("/schedule/timetable");
    expect(readFileSync(`${root}/app/schedule/sheet/page.tsx`, "utf8")).toContain(
      'redirect("/schedule/timetable")',
    );
  });
});
