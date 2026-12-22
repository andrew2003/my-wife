import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import {
  CalendarConnectView,
  type CalendarConnectViewProps,
} from "../components/calendar-connect-view";
import type { CalendarData } from "../lib/calendar-connect";

const catalogs = { vi, en } as unknown as Record<"vi" | "en", Record<string, string>>;
const escaped = (text: string) => renderToStaticMarkup(createElement("i", null, text)).slice(3, -4);
const noop = () => {};
const NOW = Date.parse("2026-11-28T02:35:00.000Z");
const SYNCED = "2026-11-28T02:01:00.000Z";

const google = {
  connected: true,
  lastSyncedAt: SYNCED,
  lastResult: "ok" as const,
  accountLabel: "demo@example.test",
};
const off = { connected: false, lastSyncedAt: null, lastResult: null, accountLabel: null };
const cell = (count: number) => ({ count, differs: false });

const data: CalendarData = {
  settings: {
    intervalMinutes: 15,
    content: { blocks: true, routines: true, reminder_minutes: 0 },
    timeZone: "Asia/Ho_Chi_Minh",
    weekStartDay: "monday",
  },
  status: { google, apple: off, nextAutoSyncAt: "2026-11-28T02:16:00.000Z" },
  reconciliation: {
    at: SYNCED,
    week: { firstDay: "2026-11-23", lastDay: "2026-11-29" },
    web: { blocks: 12, routines: 21, reminders: null },
    providers: {
      google: {
        failed: false,
        week: { blocks: cell(12), routines: cell(21), reminders: null },
        missing: 0,
        extra: 0,
        different: 0,
        repaired: 0,
        remaining: 0,
        inSync: true,
      },
    },
    inSync: true,
  },
  days: null,
};
const nothing: CalendarData = {
  ...data,
  status: { google: off, apple: off, nextAutoSyncAt: null },
  reconciliation: null,
  days: { blocks: 12, routines: 21 },
};

const base: CalendarConnectViewProps = {
  locale: "en",
  status: "ready",
  data,
  nowMs: NOW,
  busy: null,
  alerts: {},
  justSynced: {},
  justCompared: false,
  appleId: "",
  applePassword: "",
  onRetry: noop,
  onInterval: noop,
  onSync: noop,
  onDisconnect: noop,
  onConnectGoogle: noop,
  onAppleId: noop,
  onApplePassword: noop,
  onConnectApple: noop,
  onToggle: noop,
  onCompare: noop,
};
const view = (over: Partial<CalendarConnectViewProps> = {}) =>
  renderToStaticMarkup(createElement(CalendarConnectView, { ...base, ...over }));

function inOrder(html: string, texts: string[]) {
  let from = 0;
  for (const text of texts) {
    const at = html.indexOf(escaped(text), from);
    expect(at, `"${text}" after position ${from}`).toBeGreaterThanOrEqual(0);
    from = at + text.length;
  }
}
const buttonWith = (html: string, label: string) =>
  [...html.matchAll(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/g)]
    .map((m) => m[0])
    .find((b) => b.includes(escaped(label)));

describe.each(["en", "vi"] as const)("calendar connection screen in %s", (locale) => {
  const t = (key: string) => catalogs[locale][`calendar_connect.${key}`]!;

  it("draws the regions in the order of the artboard", () => {
    const html = view({ locale });
    expect(html).toContain('href="/schedule"');
    inOrder(html, [
      t("back"),
      t("title"),
      t("intro"),
      t("auto.title"),
      t("auto.cycle"),
      "Google Calendar",
      t("status.on"),
      "demo@example.test",
      "My Wife",
      t("sync"),
      t("disconnect"),
      "Apple Calendar",
      t("status.off"),
      t("apple.password"),
      t("apple.help"),
      t("apple.connect"),
      t("apple.hint"),
      t("content.title"),
      t("content.blocks"),
      t("content.routines"),
      t("content.reminders"),
      t("table.title"),
      t("table.again"),
      t("table.site"),
    ]);
  });
});

describe("calendar connection screen", () => {
  const t = (key: string) => catalogs.en[`calendar_connect.${key}`]!;

  it("shows the interval, the next sync and the last sync in the user's zone", () => {
    const html = view();
    expect(html).toContain("<strong>every 15 minutes</strong>");
    expect(html).toContain("Next automatic sync: today 09:16");
    expect(html).toContain("Today 09:01");
    expect(html).toMatch(/aria-pressed="true"[^>]*>15 minutes/);
    expect(html).toContain(`aria-label="${t("auto.group")}"`);
  });

  it("presses no pill for a saved interval outside the choices", () => {
    const html = view({ data: { ...data, settings: { ...data.settings, intervalMinutes: 20 } } });
    expect(html).not.toContain('aria-pressed="true"');
    expect(html).toContain("every 20 minutes");
  });

  it("shows three switches with the saved state", () => {
    const checked = [...view().matchAll(/role="switch" aria-checked="(true|false)"/g)].map(
      (m) => m[1],
    );
    expect(checked).toEqual(["true", "true", "false"]);
  });

  it("shows the table cells and the note", () => {
    const html = view();
    expect(html).toContain("12 events");
    expect(html).toContain("21 · matches");
    expect(html).toContain("Compared at 09:01: no event differs.");
    expect(html).toContain('role="status"');
    expect(view({ justCompared: true })).toContain("Just compared again: no event differs.");
  });

  it.each([
    ["en", 4, "could not check Apple Calendar. 4 events still differ."],
    ["en", 1, "could not check Apple Calendar. 1 event still differs."],
    ["vi", 4, "không kiểm tra được Apple Calendar. Còn 4 sự kiện lệch."],
  ] as const)("says the time once when both amber sentences show (%s, %i)", (locale, n, text) => {
    const compared = data.reconciliation!.providers.google!;
    const html = view({
      locale,
      data: {
        ...data,
        status: { ...data.status, apple: google },
        reconciliation: {
          ...data.reconciliation!,
          providers: {
            google: { ...compared, remaining: n, inSync: false },
            apple: { ...compared, failed: true, week: null, inSync: false },
          },
        },
      },
    });
    expect(html).toContain(text);
    expect(html.match(/09:01: /g)).toHaveLength(1);
  });

  it("gives the comparison columns the widths of the artboard", () => {
    const widths = [...view().matchAll(/<col class="([^"]+)"/g)].map((m) => m[1]);
    expect(widths).toEqual(["calconn-col-kind", "calconn-col", "calconn-col", "calconn-col"]);
  });

  it("marks Compare again as unavailable only with nothing connected", () => {
    const button = (over: Partial<CalendarConnectViewProps>) =>
      buttonWith(view(over), t("table.again"))!;
    expect(button({ data: nothing })).toContain("data-unavailable");
    const running = button({ busy: "sync.google" });
    expect(running).toContain("disabled");
    expect(running).not.toContain("data-unavailable");
  });

  it("reads Just now after a sync", () => {
    expect(view({ justSynced: { google: true } })).toContain(t("just_now"));
  });

  it("enables Apple connect only with both fields filled", () => {
    const empty = view({ appleId: "a@example.test" });
    expect(buttonWith(empty, t("apple.connect"))).toContain("disabled");
    expect(empty).toContain('type="email"');
    expect(empty).toContain('type="password"');
    const filled = view({ appleId: "a@example.test", applePassword: "pw" });
    expect(buttonWith(filled, t("apple.connect"))).not.toContain("disabled");
    expect(filled).not.toContain(t("apple.hint"));
  });

  it("is the empty state with nothing connected", () => {
    const html = view({ data: nothing });
    expect(html).toContain(escaped(t("google.help")));
    expect(html).toContain(t("google.connect"));
    expect(html).toContain(t("cell.not_connected"));
    expect(html).toContain("12 events");
    expect(html).not.toContain(t("sync"));
    expect(html).not.toContain("Next automatic sync");
    expect(html).not.toContain('role="status"');
    expect(buttonWith(html, t("table.again"))).toContain("disabled");
  });

  it("shows no account row without a stored account and says when never synced", () => {
    const html = view({
      data: {
        ...data,
        status: {
          ...data.status,
          google: { ...google, accountLabel: null, lastSyncedAt: null, lastResult: null },
        },
        reconciliation: null,
        days: { blocks: 1, routines: 1 },
      },
    });
    expect(html).not.toContain(`>${t("row.account")}<`);
    expect(html).toContain(t("last.never"));
    expect(html).toContain(t("cell.not_compared"));
  });

  it("shows a refused action and a failed last sync as alerts", () => {
    expect(view({ alerts: { table: "calendar_connect.error.compare" } })).toContain(
      `role="alert">${escaped(t("error.compare"))}`,
    );
    const failed = view({
      data: { ...data, status: { ...data.status, google: { ...google, lastResult: "failed" } } },
    });
    expect(failed).toContain(`role="alert">${escaped(t("error.sync"))}`);
  });

  it("has loading and error states", () => {
    expect(view({ status: "loading", data: null })).toContain(t("loading"));
    const error = view({ status: "error", data: null });
    expect(error).toContain(t("error"));
    expect(error).toContain(t("retry"));
  });
});
