import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import { HomeView, type HomeViewProps } from "../components/home-view";
import type { Overview } from "../lib/budget-overview";
import { defaultExpressionSettings } from "../lib/expressions";
import { block, blocks, item, NOW_MS, ZONE } from "./home-fixtures";

const overview = {
  cycle: { weeks: 4 },
  weekIndex: 2,
  cycleTotalVnd: 10_000_000,
  weekLimitVnd: 2_500_000,
  weekSpentVnd: 260_000,
  cycleSpentVnd: 920_000,
  cycleRemainingVnd: 9_080_000,
  todaySpentVnd: 105_000,
  todayInVnd: 0,
  weekInVnd: 0,
  cycleInVnd: 10_000_000,
} as Overview;

const dayOf = (list = blocks()) => ({
  status: "ready" as const,
  data: { date: "2026-11-28", dayOff: false, blocks: list },
});

const props = (over: Partial<HomeViewProps> = {}): HomeViewProps => ({
  locale: "en",
  day: dayOf(),
  budget: { status: "ready", overview },
  todo: {
    status: "ready",
    data: [item("setup_incomplete", "2026-11-26T02:00:00.000Z", "/settings", false)],
  },
  nowMs: NOW_MS,
  zone: ZONE,
  hasCamera: true,
  supervision: "full",
  remark: { status: "ready", text: "You are up, honey?" },
  reaction: null,
  errorKey: null,
  pendingIds: new Set<string>(),
  artAvailable: false,
  expressions: defaultExpressionSettings(),
  onComplete: () => {},
  onRetryDay: () => {},
  onRetryBudget: () => {},
  onRetryTodo: () => {},
  ...over,
});
const render = (over: Partial<HomeViewProps> = {}) =>
  renderToStaticMarkup(createElement(HomeView, props(over)));
const at = (html: string, needle: string) => {
  const index = html.indexOf(needle);
  expect(index, needle).toBeGreaterThanOrEqual(0);
  return index;
};

describe("HomeView", () => {
  it("lays out your day, next up, the character, the budget and to handle in that order", () => {
    const html = render();
    const order = [
      "Your day",
      "Next up",
      "You are up, honey?",
      "Start focus session",
      "Budget cycle",
      "To handle",
    ].map((n) => at(html, n));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("keeps a heading for the page without drawing it", () => {
    expect(render()).toMatch(/<h1 class="home-sr-only">Welcome<\/h1>/);
  });

  it("shows the day card with count, date, clock, wheel and hint", () => {
    const html = render();
    for (const needle of [
      "1/6 tasks",
      'href="/schedule"',
      "Saturday, 28 November",
      "Now 09:35",
      "Scroll to see the whole day · tap a task to mark it done",
      'aria-valuenow="17"',
    ]) {
      at(html, needle);
    }
    expect(html).toMatch(
      /tabindex="0" aria-label="Today&#x27;s schedule by hour, scroll to see the whole day"/,
    );
  });

  it("makes a button of each open or today's missed task row, and of no other row", () => {
    expect(render().match(/<button[^>]*class="home-row /g)).toHaveLength(3);
  });

  it("makes no button of a missed row once the loaded day is past", () => {
    // 29 November 00:05 in the user's zone, with 28 November still on screen.
    const html = render({ nowMs: Date.parse("2026-11-28T17:05:00.000Z") });
    expect(html.match(/<button[^>]*class="home-row /g)).toHaveLength(2);
    expect(html).not.toMatch(/<button[^>]*class="home-row "[^]{0,400}Review the weekly plan/);
  });

  it("keeps every row with a tick in flight disabled", () => {
    const pendingIds = new Set([blocks()[2]!.occurrence.id!, blocks()[4]!.occurrence.id!]);
    expect(render({ pendingIds }).match(/disabled=""/g)).toHaveLength(2);
  });

  it("shows the next block with its count and the focus link", () => {
    const html = render();
    at(html, "55:00");
    at(html, "09:00 – 10:30 · with camera");
    expect(html).toContain(`href="/schedule/focus?taskId=${blocks()[2]!.occurrence.id}"`);
  });

  it("keeps a countdown of an hour or more on one line beside the wrapping text", () => {
    // 07:35 in the user's zone, 2 hours 55 minutes before the block ends at 10:30.
    const html = render({ nowMs: NOW_MS - 2 * 60 * 60 * 1000 });
    expect(html).toContain('<span class="home-next-count">2:55:00</span>');
    const css = readFileSync(new URL("../app/home.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.home-next-count \{[^}]*white-space: nowrap;/);
    expect(css).toMatch(/\.home-next-count \{[^}]*flex-shrink: 0;/);
    expect(css).toMatch(/\.home-next-text \{[^}]*min-width: 0;/);
  });

  it("says when no monitored block is left and hides the focus button", () => {
    const html = render({ day: dayOf([block({ state: "done" })]) });
    at(html, "No blocks left today.");
    expect(html).not.toContain("Start focus session");
  });

  it("shows the budget card with the week bar and the link", () => {
    const html = render();
    for (const needle of [
      "Week 2/4",
      "10.000.000 ₫",
      "Weekly limit 2.500.000 ₫",
      'href="/budget"',
      'aria-valuenow="10"',
    ]) {
      at(html, needle);
    }
  });

  it("lists the open items as links in a scroll area of 420px", () => {
    const html = render();
    at(html, "1 task<");
    const two = [
      item("penalty_due", "2026-11-28T00:00:00.000Z", "/penalties", true),
      item("setup_incomplete", "2026-11-26T02:00:00.000Z", "/settings", false),
    ];
    at(render({ todo: { status: "ready", data: two } }), "2 tasks<");
    at(html, 'href="/todo"');
    expect(html).toContain('aria-label="Things to handle, scroll to see more"');
    expect(html).toContain("max-height:420px");
    expect(html).toMatch(/<a class="home-item" href="\/settings"/);
    const urgent = item("penalty_due", "2026-11-28T00:00:00.000Z", "/penalties", true);
    expect(render({ todo: { status: "ready", data: [urgent] } })).toMatch(
      /<a class="home-item home-item-urgent" href="\/budget\?tab=penalties"/,
    );
  });

  it("replaces the bubble with the reaction and shows its sticker", () => {
    const html = render({ reaction: { text: "Well done, honey!", allDone: false, seq: 1 } });
    at(html, "Well done, honey!");
    expect(html).not.toContain("You are up, honey?");
    at(html, "home-sticker");
  });

  it("shows typing dots while the remark loads and a fixed sentence when it fails", () => {
    at(render({ remark: { status: "loading" } }), "speech-typing");
    at(render({ remark: { status: "error" } }), en["home.bubble.fallback"]);
  });

  it("shows a refused tick as an alert without a reaction", () => {
    const html = render({ errorKey: "home.error.task_invalid_state" });
    expect(html).toMatch(/role="alert"/);
    expect(html).not.toContain("home-sticker");
  });

  it("has a loading state on every card", () => {
    const html = render({
      day: { status: "loading" },
      budget: { status: "loading" },
      todo: { status: "loading" },
    });
    for (const key of [
      "home.day.loading",
      "home.next.loading",
      "home.budget.loading",
      "home.todo.loading",
    ] as const) {
      at(html, en[key]);
    }
    expect(html).not.toContain("Start focus session");
  });

  it("has an error state on every card", () => {
    const html = render({
      day: { status: "error" },
      budget: { status: "error" },
      todo: { status: "error" },
    });
    expect(html.match(/role="alert"/g)).toHaveLength(4);
  });

  it("has an empty state on every card", () => {
    const html = render({
      day: dayOf([]),
      budget: { status: "empty" },
      todo: { status: "ready", data: [] },
    });
    for (const key of [
      "home.day.empty",
      "home.next.none",
      "home.budget.empty",
      "home.todo.empty",
    ] as const) {
      at(html, en[key]);
    }
  });

  it("gives the bubble the outer width of the artboard", () => {
    const css = readFileSync(new URL("../app/home.css", import.meta.url), "utf8");
    // 250px of text, 18px of padding on each side and the 1px border.
    expect(css).toMatch(/\.home-bubble \{[^}]*max-width: 288px;/);
  });

  it("inks links, the count, the head count and the actions with the accent text", () => {
    const css = readFileSync(new URL("../app/home.css", import.meta.url), "utf8");
    for (const selector of [
      ".home a",
      ".home-count",
      ".home-next-count",
      ".home-item-cta",
      ".home .home-area",
      ".home-tone-now .home-time",
    ]) {
      const rule = css.split("\n}").find((part) => part.includes(`\n${selector} {\n`));
      expect(rule, selector).toContain("color: var(--mw-color-accent-text);");
    }
  });

  it("declares motion only for users without a reduced-motion preference", () => {
    const css = readFileSync(new URL("../app/home.css", import.meta.url), "utf8");
    const still = css.replace(
      /@media \(prefers-reduced-motion: no-preference\)\s*\{[^]*?\n\}\n?/g,
      "",
    );
    expect(css).toContain("prefers-reduced-motion: no-preference");
    expect(still).not.toMatch(/animation\s*:/);
    expect(still).not.toMatch(/transition\s*:/);
  });
});
