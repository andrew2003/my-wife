import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi as mock } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { InboxView } from "../components/inbox-view";
import { defaultExpressionSettings } from "../lib/expressions";
import {
  answerInboxQuestion,
  canAnswer,
  chronological,
  filterQuery,
  inboxStickerKey,
  isCommandDraft,
  loadCommandSuggestions,
  loadInboxPage,
  messageExpressionState,
  sendChatMessage,
  stickerArtKey,
} from "../lib/inbox";
import { ThreadStore, defaultThreadDeps } from "../lib/inbox-thread";
import { NAV_ITEMS } from "../lib/nav";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const QID = "22222222-2222-4222-8222-222222222222";
const question = (over: Record<string, unknown> = {}) => ({
  id: QID,
  sourceService: "budget",
  kind: "budget_category",
  options: [
    { value: "cat-food", label: "Food", labelKey: "category.x" },
    { value: "cat-move", label: "Transport", labelKey: "category.x" },
    { value: "cat-out", label: "Eating out and coffee", labelKey: "category.x" },
  ],
  expiresAt: "2026-12-01T00:00:00.000Z",
  state: "delivered",
  ...over,
});
const base = {
  question: null,
  params: {},
  topic: "other",
  author: "bot",
  text: null,
  origin: null,
  delivery: null,
  digestKind: null,
  answer: null,
  sticker: null,
};
const item = (over: Record<string, unknown>) =>
  ({ ...base, ...over }) as typeof base & { id: string };
// The artboard thread, in the user's zone (UTC+7): 06:32, 07:00, 08:05 (user), 08:05, 08:50.
const wake = item({
  id: "00000971-0000-4000-8000-000000000000",
  class: "urgent",
  messageKey: "notify.demo.wake_up",
  params: { occurredAt: "2026-12-19T23:31:00.000Z" },
  createdAt: "2026-12-19T23:32:00.000Z",
  delivery: "telegram",
});
const digest = item({
  id: "00000972-0000-4000-8000-000000000000",
  class: "digest",
  digestKind: "morning",
  messageKey: "notify.digest.morning",
  params: { count: 6, occurredAt: "2026-12-20T02:00:00.000Z", amountVnd: 2_240_000 },
  createdAt: "2026-12-20T00:00:00.000Z",
  delivery: "telegram",
});
const mine = item({
  id: "00000973-0000-4000-8000-000000000000",
  class: "reply",
  messageKey: "notify.thread.user",
  author: "user",
  text: "Honey, I just transferred 40k and forgot the code.",
  origin: "web",
  createdAt: "2026-12-20T01:05:00.000Z",
});
const ask = item({
  id: "00000974-0000-4000-8000-000000000000",
  class: "question",
  messageKey: "notify.question.budget_category",
  params: { amountVnd: 40_000, occurredAt: "2026-12-20T01:02:00.000Z" },
  question: question(),
  createdAt: "2026-12-20T01:05:30.000Z",
  delivery: "telegram",
  topic: "money",
});
const late = item({
  id: "00000975-0000-4000-8000-000000000000",
  class: "timed",
  messageKey: "notify.demo.task_late",
  params: { task: "Review the week plan", minutes: 20 },
  createdAt: "2026-12-20T01:50:00.000Z",
  delivery: "telegram",
});
const thread = [wake, digest, mine, ask, late];
const now = new Date("2026-12-20T02:36:00.000Z");

describe("loading the thread", () => {
  it("asks for a page and parses it through the contract", async () => {
    const f = mock.fn(async (_url: string) =>
      json(200, { ok: true, data: { items: thread, nextCursor: "next" } }),
    );
    const res = await loadInboxPage("all", null, f);
    expect(res.status).toBe("ready");
    if (res.status === "ready") expect(res.nextCursor).toBe("next");
    const url = String(f.mock.calls[0]![0]);
    expect(url).toContain("/api/notify/inbox?");
    expect(url).toContain("limit=50");
    expect(url).not.toContain("topic=");
  });
  it("sends the cursor for an older page", async () => {
    const f = mock.fn(async (_url: string) =>
      json(200, { ok: true, data: { items: [], nextCursor: null } }),
    );
    await loadInboxPage("money", "abc", f);
    const url = String(f.mock.calls[0]![0]);
    expect(url).toContain("cursor=abc");
    expect(url).toContain("topic=money");
  });
  it("maps each filter to its query", () => {
    expect(filterQuery("all")).toEqual({});
    expect(filterQuery("task")).toEqual({ topic: "task" });
    expect(filterQuery("money")).toEqual({ topic: "money" });
    expect(filterQuery("routine")).toEqual({ topic: "routine" });
    expect(filterQuery("ask")).toEqual({ awaitingAnswer: "true" });
  });
  it("is an error on failure, a bad shape or a thrown request", async () => {
    expect((await loadInboxPage("all", null, async () => json(500, {}))).status).toBe("error");
    expect((await loadInboxPage("all", null, async () => json(200, { nope: 1 }))).status).toBe(
      "error",
    );
    const thrown = await loadInboxPage("all", null, async () => {
      throw new Error("x");
    });
    expect(thrown.status).toBe("error");
  });
  it("keeps the service order for items with the same instant", () => {
    // The service sends the newest first: the question was stored after the user's message.
    const sameTime = "2026-12-20T01:05:00.000Z";
    const q = { ...ask, createdAt: sameTime };
    const u = { ...mine, createdAt: sameTime };
    expect(chronological([q, u, wake] as never).map((i) => i.id)).toEqual([wake.id, u.id, q.id]);
  });
  it("reads the thread oldest first", () => {
    const ids = chronological([late, wake, ask] as never).map((i) => i.id);
    expect(ids).toEqual([
      "00000971-0000-4000-8000-000000000000",
      "00000974-0000-4000-8000-000000000000",
      "00000975-0000-4000-8000-000000000000",
    ]);
  });
});

describe("answers, messages and stickers", () => {
  it("posts the chosen value and reports acceptance", async () => {
    const f = mock.fn(async (_url: string, _init?: RequestInit) =>
      json(200, { ok: true, data: { state: "answered", accepted: true } }),
    );
    expect(await answerInboxQuestion(QID, "cat-food", f)).toEqual({
      status: "answered",
      accepted: true,
    });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("/api/notify/questions/answer");
    expect(JSON.parse(String(init?.body))).toEqual({ questionId: QID, value: "cat-food" });
  });
  it("reports a failed reply and an answer given elsewhere", async () => {
    expect(await answerInboxQuestion(QID, "x", async () => json(500, {}))).toEqual({
      status: "error",
    });
    const f = async () => json(200, { ok: true, data: { state: "answered", accepted: false } });
    expect(await answerInboxQuestion(QID, "x", f)).toEqual({ status: "answered", accepted: false });
  });
  const chatOk = {
    ok: true,
    data: { messageId: QID, reply: { text: "Hi" }, pendingConfirmations: [], degraded: false },
  };
  it("sends text to the chat route", async () => {
    const f = mock.fn(async (_url: string, _init?: RequestInit) => json(200, chatOk));
    expect(await sendChatMessage({ text: "/today" }, f)).toEqual({ ok: true });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("/api/chat/message");
    expect(JSON.parse(String(init?.body))).toEqual({ text: "/today" });
  });
  it("sends a sticker instead of text", async () => {
    const f = mock.fn(async (_url: string, _init?: RequestInit) => json(200, chatOk));
    await sendChatMessage({ sticker: "bear_hug" }, f);
    expect(JSON.parse(String(f.mock.calls[0]![1]?.body))).toEqual({ sticker: "bear_hug" });
  });
  it("reports a failed send", async () => {
    expect(await sendChatMessage({ text: "x" }, async () => json(502, {}))).toEqual({ ok: false });
    expect(
      await sendChatMessage({ text: "x" }, async () => {
        throw new Error("down");
      }),
    ).toEqual({ ok: false });
  });
  it("draws the four stickers from the active expression set", () => {
    const chibi = defaultExpressionSettings();
    expect(
      (["bear_hug", "cheer", "puzzled", "sleepy"] as const).map((s) => stickerArtKey(chibi, s)),
    ).toEqual(["chibi-love", "chibi-joy", "chibi-ask", "chibi-sleep"]);
    expect(stickerArtKey({ ...chibi, set: "silver_face" }, "cheer")).toBe("silver-face-joy");
  });
});

describe("command autocomplete", () => {
  it("suggests only for a slash and letters without a space", () => {
    expect(isCommandDraft("/")).toBe(true);
    expect(isCommandDraft("/ta")).toBe(true);
    expect(isCommandDraft("/task ")).toBe(false);
    expect(isCommandDraft("task")).toBe(false);
    expect(isCommandDraft("")).toBe(false);
  });
  it("reads the suggestions for the draft and the locale", async () => {
    const f = mock.fn(async (_url: string) =>
      json(200, {
        ok: true,
        data: { items: [{ name: "task", description: "Add a task to the schedule" }] },
      }),
    );
    const res = await loadCommandSuggestions("/ta", "en", f);
    expect(res).toEqual({
      status: "ready",
      items: [{ name: "task", description: "Add a task to the schedule" }],
    });
    const url = String(f.mock.calls[0]![0]);
    expect(url).toContain("/api/notify/commands/suggest?");
    expect(url).toContain("q=%2Fta");
    expect(url).toContain("locale=en");
    expect((await loadCommandSuggestions("/", "en", async () => json(500, {}))).status).toBe(
      "error",
    );
  });
});

const props = (over: Record<string, unknown> = {}) => ({
  locale: "en",
  status: "ready",
  items: chronological(thread as never),
  filter: "all",
  now,
  timeZone: "Asia/Ho_Chi_Minh",
  busyId: null,
  loadingOlder: false,
  draft: "",
  commands: [],
  stickersOpen: false,
  sending: false,
  replyError: false,
  sendError: false,
  expressions: defaultExpressionSettings(),
  artAvailable: true,
  onFilter: () => {},
  onRetry: () => {},
  onAnswer: () => {},
  onDraft: () => {},
  onPickCommand: () => {},
  onToggleStickers: () => {},
  onSticker: () => {},
  onSend: () => {},
  ...over,
});
const render = (over: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(InboxView, props(over) as never));
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"');

describe("the artboard regions", () => {
  const html = render();
  const t = text(html);
  it("has the heading and the five filter pills, the first pressed", () => {
    expect(html).toContain("<h1");
    expect(t).toContain("Messages");
    expect(html).toContain('role="group" aria-label="Filter messages"');
    for (const label of ["All", "Task reminders", "Money", "Routines", "Waiting for your answer"]) {
      expect(t).toContain(label);
    }
    expect(html.match(/aria-pressed="true"/g)?.length).toBe(1);
    expect(html.match(/aria-pressed="false"/g)?.length).toBe(4);
    expect(html.indexOf('aria-pressed="true"')).toBeLessThan(html.indexOf("Task reminders"));
  });
  it("bounds the conversation in its own focusable scroll area", () => {
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Conversation, scroll for older messages"');
  });
  it("shows the day chip and the messages in the user's zone", () => {
    expect(t).toContain("Today");
    expect(t).toContain(
      "Good morning, honey. You woke up at 06:31 sharp, I have graded the photo.",
    );
    expect(t).toContain(
      "You have 6 tasks today, deep work block at 09:00. You have 2.240.000 ₫ left this week.",
    );
    expect(t).toContain(
      "I see the 40.000 ₫ expense at 08:02. Which category should it go into, dear?",
    );
  });
  it("words the meta line of every kind of message", () => {
    expect(t).toContain("06:32 · Urgent, sent at once · sent to Telegram");
    expect(t).toContain("07:00 · Morning digest · sent to Telegram");
    expect(t).toContain("08:05 · sent from the site");
    expect(t).toContain(
      "08:05 · Question, waiting for your answer · sent to Telegram · not answered",
    );
    expect(t).toContain("08:50 · Timed reminder · sent to Telegram");
  });
  it("puts her messages on the left and the user's on the right", () => {
    expect(html.match(/inbox-hers"/g)?.length).toBe(4);
    expect(html.match(/inbox-mine"/g)?.length).toBe(1);
    expect(html).toContain("inbox-bubble-mine");
  });
  it("shows quick replies under the open question only", () => {
    expect(html.match(/class="inbox-pill"/g)?.length).toBe(3);
    expect(t).toContain("Food Transport Eating out and coffee");
  });
  it("has the composer and the help line", () => {
    expect(html).toContain('aria-label="Send a sticker"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('placeholder="Message your wife, or type / to use a command"');
    expect(t).toContain("Message");
    expect(t).toContain("Send");
    expect(t).toContain(en["inbox.help"]);
    expect(html).not.toContain('role="listbox"');
    expect(html).not.toContain("Choose a sticker");
  });
});

describe("answered question and the thread after it", () => {
  const answered = item({
    ...ask,
    question: question({ state: "answered" }),
    answer: { value: "cat-food", label: "Food", channel: "web" },
  });
  const youSaid = item({
    id: "00000981-0000-4000-8000-000000000000",
    class: "reply",
    messageKey: "notify.thread.user",
    author: "user",
    text: "cat-food",
    origin: "web",
    createdAt: "2026-12-20T02:30:00.000Z",
  });
  const confirmed = item({
    id: "00000982-0000-4000-8000-000000000000",
    class: "reply",
    messageKey: "notify.thread.answer_confirmed",
    params: { value: "cat-food", label: "Food", amountVnd: 40000 },
    createdAt: "2026-12-20T02:30:05.000Z",
  });
  const t = text(render({ items: chronological([answered, youSaid, confirmed] as never) }));
  it("shows the answer in the meta line and no quick reply", () => {
    expect(t).toContain("you answered: Food");
    expect(t).not.toContain("not answered");
    expect(render({ items: [answered] })).not.toContain('class="inbox-pill"');
  });
  it("shows the user's choice and the confirmation by label, never by id", () => {
    expect(t).toContain("Food");
    expect(t).toContain("Done! I booked 40.000 ₫ under Food. Next time please add the code.");
    expect(t).not.toContain("cat-food");
    expect(render({ items: [answered, confirmed] })).toContain("inbox-bubble-good");
    const plain = item({ ...confirmed, id: "x", params: { value: "cat-food", label: "Food" } });
    expect(text(render({ items: [plain] }))).toContain("Done, I noted Food.");
  });
});

describe("user entries and stickers", () => {
  it("shows a reply's free text and the origin", () => {
    const reply = item({
      id: "00000991-0000-4000-8000-000000000000",
      class: "reply",
      messageKey: "notify.thread.reply",
      text: "Cheer up, dear.",
      createdAt: "2026-12-20T02:31:00.000Z",
    });
    const t = text(render({ items: [reply] }));
    expect(t).toContain("Cheer up, dear.");
    expect(t).toContain("02:31".replace("02", "09") + " · Reply");
    const tg = item({ ...mine, id: "00000992-0000-4000-8000-000000000000", origin: "telegram" });
    expect(text(render({ items: [tg] }))).toContain("sent from Telegram");
  });
  it("draws a sent sticker on the right at 96 px from the active set", () => {
    const sticker = item({
      ...mine,
      id: "00000993-0000-4000-8000-000000000000",
      sticker: "sleepy",
      text: "sleepy",
    });
    const html = render({ items: [sticker] });
    expect(html).toContain("inbox-sticker-row");
    expect(html).toContain("height:96px");
    expect(html).toContain("chibi-sleep");
    expect(html).not.toContain("inbox-bubble-mine");
    expect(text(html)).toContain("08:05 · sent from the site".replace("08:05", "08:05"));
  });
  it("shows the delivery of a message that stayed in the inbox", () => {
    const only = item({ ...late, id: "00000994-0000-4000-8000-000000000000", delivery: "inbox" });
    expect(text(render({ items: [only] }))).toContain("shown here only");
  });
});

describe("expressions of her messages", () => {
  it("follows the accepted rule", () => {
    expect(messageExpressionState(wake as never)).toBe("greeting");
    expect(messageExpressionState(late as never)).toBe("greeting");
    expect(messageExpressionState(digest as never)).toBe("news");
    expect(messageExpressionState(ask as never)).toBe("needs_answer");
    expect(
      messageExpressionState({ ...ask, question: question({ state: "answered" }) } as never),
    ).toBe("task_done");
    expect(messageExpressionState({ ...late, class: "reply" } as never)).toBe("task_done");
  });
  it("draws each message at 84 px with the user's mapping", () => {
    const html = render();
    expect(html).toContain("height:84px");
    expect(html).toContain("chibi-greet");
    expect(html).toContain("chibi-ask");
    expect(
      render({ expressions: { set: "silver_face", map: defaultExpressionSettings().map } }),
    ).toContain("silver-face-greet");
  });
  it("falls back to original art without a private art directory", () => {
    const html = render({ artAvailable: false });
    expect(html).toContain("fallback-art");
    expect(html).not.toContain("mascot-art");
  });
  it("keeps the dashboard's sticker rule", () => {
    const open = { ...ask, question: question({ expiresAt: "2027-01-01T00:00:00.000Z" }) };
    expect(canAnswer(open as never, now)).toBe(true);
    expect(inboxStickerKey(open as never, now, defaultExpressionSettings())).toBe("chibi-ask");
  });
});

describe("command listbox and sticker picker", () => {
  const commands = [
    { name: "task", description: "Add a task to the schedule" },
    { name: "spend", description: "Record a cash expense" },
  ];
  it("shows the listbox while the draft is a slash and letters", () => {
    const html = render({ draft: "/t", commands });
    expect(html).toContain('role="listbox" aria-label="Command suggestions"');
    expect(html.match(/role="option"/g)?.length).toBe(2);
    expect(text(html)).toContain("/task Add a task to the schedule");
  });
  it("hides it after a space or without matches", () => {
    expect(render({ draft: "/task x", commands })).not.toContain("listbox");
    expect(render({ draft: "/zzz", commands: [] })).not.toContain("listbox");
  });
  it("opens the picker with four named stickers", () => {
    const html = render({ stickersOpen: true });
    expect(html).toContain('role="group" aria-label="Choose a sticker"');
    for (const name of ["Bear hug", "Cheering", "Puzzled", "Sleepy"]) {
      expect(html).toContain(`aria-label="${name} sticker"`);
    }
    expect(html).toContain('aria-expanded="true"');
  });
});

describe("loading, empty and error states", () => {
  it("shows one muted placeholder line while loading, named for screen readers", () => {
    const html = render({ status: "loading", items: [] });
    expect(html).toContain("mw-skeleton");
    expect(html).toContain(`aria-label="${en["inbox.loading"]}"`);
  });
  it("shows the empty line of a section", () => {
    expect(text(render({ items: [], filter: "money" }))).toContain(
      "No messages in this section yet.",
    );
  });
  it("shows an alert with retry when the thread did not load", () => {
    const html = render({ status: "error", items: [] });
    expect(html).toContain('role="alert"');
    expect(text(html)).toContain(`${en["inbox.error"]} ${en["inbox.retry"]}`);
  });
  it("shows a failed quick reply and a failed send above the composer", () => {
    expect(text(render({ replyError: true }))).toContain(en["inbox.error.reply"]);
    const html = render({ sendError: true, draft: "hello" });
    expect(text(html)).toContain(en["inbox.error.send"]);
    expect(html).toContain('value="hello"');
  });
});

describe("locales and navigation", () => {
  it("is in the navigation with labels in both locales", () => {
    expect(NAV_ITEMS.some((i) => i.href === "/inbox")).toBe(true);
    expect(en).toHaveProperty(["nav.inbox"]);
    expect(vi).toHaveProperty(["nav.inbox"]);
  });
  it("has every key of the screen in both locales", () => {
    const keys = Object.keys(en).filter(
      (k) => k.startsWith("inbox.") || k.startsWith("notify.thread.answer_confirmed"),
    );
    expect(keys.length).toBeGreaterThan(30);
    for (const key of keys) expect(vi).toHaveProperty([key]);
  });
  it("renders the artboard wording in Vietnamese", () => {
    const t = text(render({ locale: "vi" }));
    expect(t).toContain("Tin nhắn");
    expect(t).toContain("Hôm nay");
    expect(t).toContain("06:32 · Khẩn, gửi ngay · đã gửi Telegram");
    expect(t).toContain("Chào buổi sáng anh yêu. Anh dậy đúng 06:31 luôn, em chấm ảnh rồi nha.");
    expect(t).toContain("chưa trả lời");
    expect(t).toContain("Gửi em");
    expect(render({ locale: "vi" })).toContain(
      'placeholder="Nhắn cho vợ yêu, hoặc gõ / để dùng lệnh"',
    );
  });
  it("leaves no Vietnamese in English", () => {
    expect(text(render())).not.toMatch(/[ăâêôơưđ]/i);
  });
});

describe("chat question texts", () => {
  it("has a text for every question kind in both locales", () => {
    for (const kind of [
      "budget_category",
      "routine_checkin",
      "carry_over",
      "supervision_taper",
      "other",
    ]) {
      expect(en).toHaveProperty([`notify.question.${kind}`]);
      expect(vi).toHaveProperty([`notify.question.${kind}`]);
    }
  });
  it.each(["en", "vi"] as const)(
    "shows the budget question in %s without the fallback",
    (locale) => {
      const html = render({ locale, items: [ask] });
      const dict = locale === "en" ? en : vi;
      expect(html).not.toContain(dict["inbox.message_unavailable"]);
      expect(html).toContain(dict["notify.question.budget_category"].split("{")[0]!.trim());
    },
  );
});

describe("a failed reload keeps the thread", () => {
  it("shows an alert line with retry next to the thread", () => {
    const html = render({ refreshError: true });
    expect(html).toContain("inbox-chat");
    expect(text(html)).toContain(en["inbox.error.refresh"]);
  });
});

const page = (items: unknown[], nextCursor: string | null = null) =>
  ({ status: "ready", items, nextCursor }) as never;
const flush = () => new Promise((r) => setTimeout(r, 0));
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const makeDeps = (over: Record<string, unknown> = {}) => ({
  ...defaultThreadDeps("en"),
  loadPage: mock.fn(async () => page([wake])),
  loadZone: async () => "Asia/Ho_Chi_Minh",
  answer: mock.fn(async () => ({ status: "answered", accepted: true }) as never),
  send: mock.fn(async () => ({ ok: true })),
  suggest: mock.fn(async () => ({ status: "ready", items: [] }) as never),
  clock: () => now,
  ...over,
});

describe("thread store", () => {
  it("keeps the draft when a send fails and does not re-read", async () => {
    const deps = makeDeps({ send: mock.fn(async () => ({ ok: false })) });
    const store = new ThreadStore(deps as never);
    await store.load("all", false);
    await store.setDraft("hello");
    await store.sendDraft();
    expect(store.getState().draft).toBe("hello");
    expect(store.getState().sendError).toBe(true);
    expect(deps.loadPage).toHaveBeenCalledTimes(1);
  });
  it("re-reads the thread after every successful write", async () => {
    const deps = makeDeps();
    const store = new ThreadStore(deps as never);
    await store.load("money", false);
    await store.setDraft("hello");
    await store.sendDraft();
    expect(store.getState().draft).toBe("");
    expect(deps.loadPage).toHaveBeenCalledTimes(2);
    await store.sendSticker("cheer");
    expect(deps.loadPage).toHaveBeenCalledTimes(3);
    await store.answer(QID, "cat-food");
    expect(deps.loadPage).toHaveBeenCalledTimes(4);
    // The same filter is read each time.
    expect((deps.loadPage.mock.calls as unknown as string[][]).map((c) => c[0])).toEqual([
      "money",
      "money",
      "money",
      "money",
    ]);
  });
  it("does not re-read after a failed quick reply", async () => {
    const deps = makeDeps({ answer: mock.fn(async () => ({ status: "error" }) as never) });
    const store = new ThreadStore(deps as never);
    await store.load("all", false);
    await store.answer(QID, "x");
    expect(store.getState().replyError).toBe(true);
    expect(deps.loadPage).toHaveBeenCalledTimes(1);
  });
  it("keeps the thread and raises the alert when a quiet reload fails", async () => {
    const results = [page([wake, late]), { status: "error" }];
    const deps = makeDeps({ loadPage: mock.fn(async () => results.shift() as never) });
    const store = new ThreadStore(deps as never);
    await store.load("all", false);
    await store.send({ text: "hi" });
    const s = store.getState();
    expect(s.items).toHaveLength(2);
    expect(s.status).toBe("ready");
    expect(s.refreshError).toBe(true);
  });
  it("shows the error state when the first read fails", async () => {
    const store = new ThreadStore(
      makeDeps({ loadPage: async () => ({ status: "error" }) }) as never,
    );
    await store.load("all", false);
    expect(store.getState().status).toBe("error");
  });
  it("lets the newer read win when the filter changes", async () => {
    const slow = deferred<unknown>();
    const deps = makeDeps({
      loadPage: mock.fn((filter: string) =>
        filter === "task" ? (slow.promise as never) : Promise.resolve(page([digest])),
      ),
    });
    const store = new ThreadStore(deps as never);
    const first = store.load("task", false);
    await store.load("money", false);
    slow.resolve(page([wake]));
    await first;
    expect(store.getState().filter).toBe("money");
    expect(store.getState().items.map((i) => i.id)).toEqual([digest.id]);
  });
  it("appends older pages without duplicates and keeps the scroll place", async () => {
    const results = [page([late, ask], "c1"), page([ask, mine], null)];
    const deps = makeDeps({ loadPage: mock.fn(async () => results.shift() as never) });
    const store = new ThreadStore(deps as never);
    await store.load("all", false);
    await store.loadOlder(900);
    const s = store.getState();
    expect(s.items.map((i) => i.id)).toEqual([late.id, ask.id, mine.id]);
    expect(s.nextCursor).toBeNull();
    expect(s.scroll).toEqual({ kind: "keep", height: 900 });
    await store.loadOlder(900);
    expect(deps.loadPage).toHaveBeenCalledTimes(2);
  });
  it("drops an older page that arrives after the filter changed", async () => {
    const older = deferred<unknown>();
    const calls: (string | null)[] = [];
    const deps = makeDeps({
      loadPage: mock.fn((filter: string, cursor: string | null = null) => {
        calls.push(cursor);
        if (cursor) return older.promise as never;
        return Promise.resolve(
          page(filter === "all" ? [late] : [digest], filter === "all" ? "c1" : null),
        );
      }),
    });
    const store = new ThreadStore(deps as never);
    await store.load("all", false);
    const pending = store.loadOlder(500);
    await store.load("money", false);
    older.resolve(page([wake], "c2"));
    await pending;
    const s = store.getState();
    expect(s.items.map((i) => i.id)).toEqual([digest.id]);
    expect(s.nextCursor).toBeNull();
    expect(s.loadingOlder).toBe(false);
  });
  it("applies only the latest command suggestions", async () => {
    const early = deferred<unknown>();
    const deps = makeDeps({
      suggest: mock.fn((draft: string) =>
        draft === "/t"
          ? (early.promise as never)
          : Promise.resolve({ status: "ready", items: [{ name: "task", description: "d" }] }),
      ),
    });
    const store = new ThreadStore(deps as never);
    const first = store.setDraft("/t");
    await store.setDraft("/ta");
    early.resolve({ status: "ready", items: [{ name: "today", description: "x" }] });
    await first;
    await flush();
    expect(store.getState().commands.map((c) => c.name)).toEqual(["task"]);
    await store.setDraft("hello");
    expect(store.getState().commands).toEqual([]);
  });
});
