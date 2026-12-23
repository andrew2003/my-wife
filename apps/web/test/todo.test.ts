import { ActionItemKindSchema, type ActionItemKind, type ActionItemView } from "@my-wife/contracts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TodoView, type TodoViewProps } from "../components/todo-view";
import { translate } from "../lib/i18n";
import {
  botChip,
  channelName,
  loadTodo,
  loadTodoSettings,
  todoArea,
  todoCounts,
  todoRows,
  type TodoData,
} from "../lib/todo";
import { item, NOW_MS, ZONE } from "./home-fixtures";

const view = (
  kind: ActionItemKind,
  openedAt: string,
  link: string,
  over: Partial<ActionItemView> = {},
): ActionItemView => ({
  ...item(kind, openedAt, link, false),
  messagedAt: null,
  inNextDigest: false,
  ...over,
});

/** The six items of the demo seed, as the note lists them. */
const demo = (): ActionItemView[] => [
  view("task_late", "2026-11-28T01:50:00Z", "/schedule", {
    urgent: true,
    messagedAt: "2026-11-28T01:50:00Z",
    title: { key: "schedule.action.task_late", params: { task: "Review the weekly plan" } },
  }),
  view("transaction_unassigned", "2026-11-28T01:02:00Z", "/anomalies", {
    urgent: true,
    messagedAt: "2026-11-28T01:05:00Z",
    title: { key: "budget.action.transaction_unassigned", params: { amountVnd: 40_000 } },
  }),
  view("commitment_unsigned", "2026-11-26T02:00:00Z", "/budget/sheet", { inNextDigest: true }),
  view("penalty_due", "2026-11-23T02:00:00Z", "/penalties", {
    inNextDigest: true,
    title: {
      key: "rules.action.penalty_due",
      params: { amountVnd: 50_000, dueDate: "2026-11-30" },
    },
  }),
  view("calendar_not_connected", "2026-11-20T02:00:00Z", "/schedule/calendar", {
    inNextDigest: true,
    title: { key: "sync.calendar.action.not_connected", params: { provider: "Apple" } },
  }),
  view("setup_incomplete", "2026-11-16T02:00:00Z", "/settings", { inNextDigest: true }),
];

const data = (over: Partial<TodoData> = {}): TodoData => ({
  items: demo(),
  doneTodayCount: 0,
  nextDigest: { itemCount: 4, message: { key: "notify.todo_digest", params: { count: 4 } } },
  ...over,
});

const NOW = new Date(NOW_MS);

describe("area of a link", () => {
  it.each([
    ["/budget", "budget"],
    ["/budget?tab=unusual", "budget"],
    ["/budget/sheet", "budget"],
    ["/anomalies", "budget"],
    ["/penalties", "budget"],
    ["/faults", "budget"],
    ["/debts", "budget"],
    ["/schedule", "schedule"],
    ["/schedule/calendar", "schedule"],
    ["/routines", "routines"],
    ["/settings/models", "settings"],
    ["/inbox", "messages"],
    ["/unknown", null],
    ["/budgetary", null],
  ])("%s is %s", (link, area) => {
    expect(todoArea(link)).toBe(area);
  });

  it.each([
    ["/receipts/r1", "budget", "budget"],
    ["/inbox", "budget", "budget"],
    ["/budget/funding", "budget", "budget"],
    ["/inbox", "notify", "messages"],
    ["/receipts/r1", "notify", null],
  ] as const)("%s owned by %s is %s", (link, ownerService, area) => {
    expect(todoArea(link, ownerService)).toBe(area);
  });

  it("shows and counts budget items under Budget, whatever their link", () => {
    const items = [
      view("template_confirmation", "2026-11-28T00:00:00Z", "/receipts/r1", {
        ownerService: "budget",
      }),
      view("transaction_unassigned", "2026-11-27T00:00:00Z", "/inbox", { ownerService: "budget" }),
    ];
    expect(todoCounts(items).budget).toBe(2);
    expect(todoRows(items, NOW, ZONE, "en").map((r) => [r.area, r.link])).toEqual([
      ["budget", "/receipts/r1"],
      ["budget", "/inbox"],
    ]);
  });

  it("counts the four areas, also at zero, and everything under all", () => {
    const items = [...demo(), view("question_open", "2026-11-28T00:00:00Z", "/inbox")];
    expect(todoCounts(items)).toEqual({
      all: 7,
      budget: 3,
      schedule: 2,
      routines: 0,
      settings: 1,
    });
  });
});

describe("rows", () => {
  const rows = () => todoRows(data().items, NOW, ZONE, "en");

  it("orders urgent first, then the newest opened", () => {
    expect(rows().map((r) => r.kind)).toEqual([
      "task_late",
      "transaction_unassigned",
      "commitment_unsigned",
      "penalty_due",
      "calendar_not_connected",
      "setup_incomplete",
    ]);
  });

  it("shows today with a time and older days as DD/MM, yesterday included", () => {
    const list = todoRows(
      [
        view("task_late", "2026-11-28T01:02:00Z", "/schedule"),
        view("task_late", "2026-11-27T01:02:00Z", "/schedule"),
      ],
      NOW,
      ZONE,
      "en",
    );
    expect(list.map((r) => r.since)).toEqual(["today 08:02", "27/11"]);
    expect(todoRows(data().items, NOW, ZONE, "vi")[0]!.since).toBe("hôm nay 08:50");
  });

  it("uses the To do title override, else the producer title", () => {
    const titles = rows().map((r) => r.title);
    expect(titles[0]).toBe("“Review the weekly plan” is not done");
    expect(titles[3]).toBe("A 50.000 ₫ penalty is unpaid, due 30/11");
    expect(titles[1]).toBe(
      translate("en", "budget.action.transaction_unassigned", { amountVnd: "40.000 ₫" }),
    );
  });

  it("says a title cannot be shown when the key is unknown", () => {
    const [row] = todoRows(
      [
        view("task_late", "2026-11-28T01:00:00Z", "/schedule", {
          title: { key: "nope", params: {} },
        }),
      ],
      NOW,
      ZONE,
      "en",
    );
    expect(row!.title).toBe(translate("en", "inbox.message_unavailable"));
  });

  it("links through the current pages and labels the button by kind", () => {
    expect(rows().map((r) => [r.link, r.cta])).toEqual([
      ["/schedule", "Open today's schedule"],
      ["/budget?tab=unusual", "Assign category"],
      ["/budget/sheet", "Open budget sheet"],
      ["/budget?tab=penalties", "View penalties"],
      ["/schedule/calendar", "Connect calendars"],
      ["/settings", "Open settings"],
    ]);
  });

  it("has a button label for every kind of the contract", () => {
    for (const kind of ActionItemKindSchema.options) {
      for (const locale of ["vi", "en"] as const) {
        const [row] = todoRows(
          [view(kind, "2026-11-28T01:00:00Z", "/settings")],
          NOW,
          ZONE,
          locale,
        );
        expect(row!.cta).not.toMatch(/^home\./);
      }
    }
  });

  it("has a detail line for the six drawn kinds only", () => {
    const details = rows().map((r) => r.detail);
    expect(details.every(Boolean)).toBe(true);
    expect(details[4]).toBe(
      "Disappears when connected, or when you choose not to use Apple Calendar.",
    );
    const drawn = new Set(rows().map((r) => r.kind));
    for (const kind of ActionItemKindSchema.options.filter((k) => !drawn.has(k))) {
      const [row] = todoRows([view(kind, "2026-11-28T01:00:00Z", "/settings")], NOW, ZONE, "en");
      expect(row!.detail, kind).toBeNull();
    }
  });
});

describe("bot chip", () => {
  const chip = (over: Partial<ActionItemView>, locale: "vi" | "en" = "en") =>
    botChip(view("task_late", "2026-11-28T01:00:00Z", "/schedule", over), NOW, ZONE, locale);

  it("prefers the next digest over an earlier message", () => {
    expect(chip({ inNextDigest: true, messagedAt: "2026-11-28T01:05:00Z" })).toEqual({
      tone: "next",
      text: "Will be counted in the next digest",
    });
  });

  it("gives the time of a message today, and the day of an earlier one", () => {
    expect(chip({ messagedAt: "2026-11-28T01:05:00Z" })).toEqual({
      tone: "messaged",
      text: "I messaged you separately at 08:05, not repeated in the digest",
    });
    expect(chip({ messagedAt: "2026-11-27T01:05:00Z" }, "vi")!.text).toBe(
      "Em đã nhắn riêng lúc 08:05 27/11, không nhắc lại trong tin tổng hợp",
    );
  });

  it("shows nothing for an item that was not messaged and is not in a digest", () => {
    expect(chip({})).toBeNull();
  });
});

describe("channel", () => {
  it.each([
    [false, false, "telegram", "Telegram"],
    [false, false, "discord", "Telegram"],
    [true, false, "discord", "Telegram"],
    [false, true, "telegram", "Discord"],
    [true, true, "discord", "Discord"],
    [true, true, "telegram", "Telegram"],
  ] as const)("telegram %s discord %s prefer %s is %s", (telegram, discord, preferred, name) => {
    expect(channelName({ telegram, discord }, preferred, "en")).toBe(name);
  });
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("loading", () => {
  it("reads the list with its counts and digest", async () => {
    const res = await loadTodo(async () => json({ ok: true, data: data() }));
    expect(res.status).toBe("ready");
    expect(res.status === "ready" && res.data.nextDigest?.itemCount).toBe(4);
  });

  it.each([
    ["a refusal", () => json({ ok: false, error: { code: "x", message: "x" } })],
    ["a failed status", () => json({}, 500)],
    ["a wrong shape", () => json({ ok: true, data: {} })],
  ])("is an error on %s", async (_, reply) => {
    expect(await loadTodo(async () => reply())).toEqual({ status: "error" });
  });

  it("reads the zone, the digest switch and the preferred channel", async () => {
    const res = await loadTodoSettings(async () =>
      json({
        ok: true,
        data: {
          values: {
            "calendar.time_zone": "Europe/Paris",
            "notify.todo_digest_enabled": false,
            "notify.channel": "discord",
          },
        },
      }),
    );
    expect(res).toEqual({ timeZone: "Europe/Paris", digestEnabled: false, channel: "discord" });
  });

  it("falls back to the setting defaults", async () => {
    expect(await loadTodoSettings(async () => json({}, 500))).toEqual({
      timeZone: "Asia/Ho_Chi_Minh",
      digestEnabled: true,
      channel: "telegram",
    });
  });
});

const props = (over: Partial<TodoViewProps> = {}): TodoViewProps => ({
  locale: "en",
  todo: { status: "ready", data: data() },
  channel: "Telegram",
  digestEnabled: true,
  zone: ZONE,
  nowMs: NOW_MS,
  filter: "all",
  artAvailable: false,
  onFilter: () => {},
  onRetry: () => {},
  ...over,
});
const render = (over: Partial<TodoViewProps> = {}) =>
  renderToStaticMarkup(createElement(TodoView, props(over)));
const tiles = (html: string) =>
  [...html.matchAll(/class="todo-tile-value">([^<]*)</g)].map((m) => m[1]);
const pills = (html: string) =>
  [...html.matchAll(/<button[^>]*aria-pressed="(\w+)"[^>]*>([^<]*)<\/button>/g)].map((m) => [
    m[2],
    m[1],
  ]);
const count = (html: string, needle: string) => html.split(needle).length - 1;

const EMPTY_TEXT = "Nothing left open in this section. I will not send a digest for it.";
const NOTHING_SENT =
  "Nothing is sent, because there is nothing left that I have not messaged you about.";

describe("To handle screen", () => {
  it("draws the regions of the artboard with the demo values", () => {
    const html = render();
    expect(html).toContain(">To handle</h1>");
    expect(tiles(html)).toEqual(["6", "2", "0"]);
    expect(html).toContain("Already messaged on Telegram");
    expect(pills(html)).toEqual([
      ["All · 6", "true"],
      ["Budget · 3", "false"],
      ["Schedule · 2", "false"],
      ["Routines · 0", "false"],
      ["Settings · 1", "false"],
    ]);
    expect(html).toContain('role="group" aria-label="Filter by area"');
    expect(html).toContain('aria-label="Things to handle, scroll to see more"');
    expect(html).toContain("max-height:400px");
    expect(html).toContain("Open since today 08:02");
    expect(count(html, 'class="todo-go"')).toBe(6);
    expect(html).toContain("How I message you on Telegram about this list");
    expect(count(html, "<li>")).toBe(3);
    expect(html).toContain(
      "“Honey, you still have 4 things to handle on the site.” with a link to this page",
    );
    expect(html).not.toContain("Prototype");
  });

  it("gives every row the late border, urgent or not", () => {
    const html = render();
    expect(count(html, 'class="todo-row"')).toBe(6);
    const css = readFileSync(join(__dirname, "../app/todo.css"), "utf8");
    expect(css).toMatch(/\.todo-row \{[^}]*border: 1px solid var\(--mw-late-ink\);/);
  });

  it("is Vietnamese in vi", () => {
    const html = render({ locale: "vi" });
    expect(html).toContain("Việc cần xử lý");
    expect(html).toContain("Lọc theo khu vực");
    expect(html).toContain("Anh yêu ơi, anh còn 4 việc cần xử lý trên web nha.");
  });

  it("filters the rows and keeps the tiles on the whole list", () => {
    const html = render({ filter: "settings" });
    expect(count(html, 'class="todo-go"')).toBe(1);
    expect(tiles(html)).toEqual(["6", "2", "0"]);
  });

  it("shows Messages rows under All only", () => {
    const items = [view("question_open", "2026-11-28T00:00:00Z", "/inbox")];
    expect(render({ todo: { status: "ready", data: data({ items }) } })).toContain(">Messages<");
  });

  it("shows the empty box for a filter with nothing", () => {
    const html = render({ filter: "routines" });
    expect(html).toContain(EMPTY_TEXT);
    expect(count(html, 'class="todo-go"')).toBe(0);
  });

  it("shows nothing open", () => {
    const html = render({
      todo: { status: "ready", data: data({ items: [], nextDigest: null }) },
    });
    expect(tiles(html)).toEqual(["0", "0", "0"]);
    expect(html).toContain("All · 0");
    expect(html).toContain(EMPTY_TEXT);
    expect(html).toContain(NOTHING_SENT);
  });

  it("says nothing about the next digest when the digest is switched off", () => {
    const html = render({
      digestEnabled: false,
      todo: {
        status: "ready",
        data: data({
          items: [view("task_late", "2026-11-28T01:00:00Z", "/schedule")],
          nextDigest: null,
        }),
      },
    });
    expect(html).not.toContain(NOTHING_SENT);
    expect(html).not.toContain("The next digest will be");
    expect(html).not.toContain("todo-bot");
  });

  it("shows skeletons and no numbers while loading", () => {
    const html = render({ todo: { status: "loading" } });
    expect(tiles(html)).toEqual([]);
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("The next digest will be");
  });

  it("shows an alert with retry on error", () => {
    const html = render({ todo: { status: "error" } });
    expect(html).toContain('role="alert"');
    expect(html).toContain(translate("en", "home.retry"));
    expect(tiles(html)).toEqual([]);
    expect(html).not.toContain("The next digest will be");
  });
});
