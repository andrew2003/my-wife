import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { createDemoRemarkProvider } from "../src/llm";
import { renderMessage } from "../src/i18n";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

async function ask(payload: Record<string, unknown>) {
  const app = await createApp(config, {
    provider: createDemoRemarkProvider(),
    readSettings: async () => ({}),
  });
  const res = await app.inject({
    method: "POST",
    url: "/remarks",
    headers: { "x-user-id": "u1" },
    payload,
  });
  return res.json().data as { text: string; source: string };
}

describe("ai.remark.fallback (Q-0019)", () => {
  it("uses the canvas sentence in vi", () => {
    expect(renderMessage({ key: "ai.remark.fallback", params: {} }, "vi")).toBe(
      "Em ở đây với anh nè.",
    );
  });
});

describe("demo remark provider", () => {
  it.each([
    ["en", "Lunch", "You have 5 tasks today. After the deep work block we have lunch, honey."],
    [
      "vi",
      "Ăn trưa",
      "Hôm nay anh có 5 việc. Xong khối làm việc sâu là mình ăn trưa nha chồng yêu.",
    ],
  ])("answers the schedule screen in %s with the canvas sentence", async (locale, block, text) => {
    const data = await ask({
      screen: "schedule",
      facts: { tasksToday: 5, nextBlock: block },
      locale,
    });
    expect(data).toEqual({ text, source: "model" });
  });

  it("fills the count from the facts", async () => {
    const data = await ask({
      screen: "schedule",
      facts: { tasksToday: 3, nextBlock: "Lunch" },
      locale: "en",
    });
    expect(data.text).toContain("3 tasks");
    expect(data.source).toBe("model");
  });

  it.each([
    ["an unknown screen", { screen: "nowhere", facts: { tasksToday: 5, nextBlock: "Lunch" } }],
    ["missing facts", { screen: "schedule", facts: { tasksToday: 5 } }],
    ["a non-numeric count", { screen: "schedule", facts: { tasksToday: "x", nextBlock: "Lunch" } }],
  ])("returns the localized fallback for %s", async (_n, body) => {
    const data = await ask({ ...body, locale: "vi" });
    expect(data).toEqual({ text: "Em ở đây với anh nè.", source: "fallback" });
  });

  it("delegates requests that are not remarks to the base provider", async () => {
    const provider = createDemoRemarkProvider();
    const res = await provider.complete({ system: "persona", userText: "hello", locale: "en" });
    expect(res.text).toBe("hello");
  });
});

describe("demo remark of the home screen", () => {
  const facts = { tasksDone: 1, tasksToday: 6, nextBlock: "Deep work block" };

  it.each([
    ["en", 9, "You are up, honey? I have arranged today's schedule, we start at 9."],
    ["vi", 9, "Anh yêu dậy rồi à? Em xếp lịch hôm nay xong rồi nè, 9 giờ mình bắt đầu nha."],
    ["en", "14:30", "You are up, honey? I have arranged today's schedule, we start at 14:30."],
    ["vi", "14:30", "Anh yêu dậy rồi à? Em xếp lịch hôm nay xong rồi nè, 14:30 mình bắt đầu nha."],
  ])("answers in %s with the canvas sentence (start %s)", async (locale, nextStart, text) => {
    const data = await ask({ screen: "home", facts: { ...facts, nextStart }, locale });
    expect(data).toEqual({ text, source: "model" });
  });

  it("returns the localized fallback when no block is left to start", async () => {
    const data = await ask({ screen: "home", facts, locale: "vi" });
    expect(data).toEqual({ text: "Em ở đây với anh nè.", source: "fallback" });
  });
});

describe("demo remark of the budget screen", () => {
  const facts = { weekPercent: 10, unknownCount: 1, unknownVnd: 40000 };

  it.each([
    [
      "vi",
      "Tuần này anh mới tiêu 10% hạn mức thôi, giỏi quá. Còn một khoản 40.000 ₫ em chưa biết xếp vào đâu nè.",
    ],
    [
      "en",
      "You have only used 10% of this week's limit, well done. There is one 40.000 ₫ expense I do not know where to put.",
    ],
  ])("answers in %s with the canvas sentence", async (locale, text) => {
    const data = await ask({ screen: "budget", facts, locale });
    expect(data).toEqual({ text, source: "model" });
  });

  it.each([
    [
      "vi",
      "Tuần này anh mới tiêu 35% hạn mức thôi, giỏi quá. Còn 3 khoản, tổng 1.250.000 ₫, em chưa biết xếp vào đâu nè.",
    ],
    [
      "en",
      "You have only used 35% of this week's limit, well done. There are 3 expenses, 1.250.000 ₫ in total, that I do not know where to put.",
    ],
  ])("states the count and the total of several unknown expenses in %s", async (locale, text) => {
    const several = { weekPercent: 35, unknownCount: 3, unknownVnd: 1250000 };
    const data = await ask({ screen: "budget", facts: several, locale });
    expect(data).toEqual({ text, source: "model" });
  });

  it.each([
    ["vi", "Tuần này anh mới tiêu 0% hạn mức thôi, giỏi quá."],
    ["en", "You have only used 0% of this week's limit, well done."],
  ])("leaves out unknown expenses in %s when there are none", async (locale, text) => {
    const none = { weekPercent: 0, unknownCount: 0, unknownVnd: 0 };
    const data = await ask({ screen: "budget", facts: none, locale });
    expect(data).toEqual({ text, source: "model" });
  });

  it.each([
    ["a missing percent", { unknownCount: 1, unknownVnd: 40000 }],
    ["a missing count", { weekPercent: 10, unknownVnd: 40000 }],
    ["a missing amount", { weekPercent: 10, unknownCount: 1 }],
    ["a formatted amount", { ...facts, unknownVnd: "40.000" }],
    ["a fractional percent", { ...facts, weekPercent: 10.4 }],
    ["a negative count", { ...facts, unknownCount: -1 }],
    ["a used up week limit", { ...facts, weekPercent: 100 }],
  ])("returns the localized fallback for %s", async (_n, bad) => {
    const data = await ask({ screen: "budget", facts: bad, locale: "vi" });
    expect(data).toEqual({ text: "Em ở đây với anh nè.", source: "fallback" });
  });
});

describe("demo remark provider, to do screen", () => {
  it.each([
    [
      "en",
      "I cannot do these for you. Once you handle one it disappears, and I stop reminding you.",
    ],
    [
      "vi",
      "Mấy việc này em không tự làm thay anh được. Anh xử lý xong là nó tự biến mất, em khỏi phải nhắc nữa nha.",
    ],
  ])("answers the todo screen in %s with the canvas sentence", async (locale, text) => {
    const data = await ask({ screen: "todo", facts: {}, locale });
    expect(data).toEqual({ text, source: "model" });
  });
});

describe("demo remark provider, inbox screen", () => {
  it.each([
    [
      "en",
      "Just message me naturally, as you would talk to your wife. Tasks, spending, schedule questions, I understand them all.",
    ],
    [
      "vi",
      "Anh cứ nhắn tự nhiên như nói chuyện với vợ. Ghi việc, ghi chi tiêu, hỏi lịch, em hiểu hết.",
    ],
  ])("answers the inbox screen in %s with the canvas sentence", async (locale, text) => {
    const data = await ask({ screen: "inbox", facts: {}, locale });
    expect(data).toEqual({ text, source: "model" });
  });
});

describe("demo remark of the routines screen", () => {
  const facts = { wakeStreak: 5, bedtimeReminder: "22:30" };

  it.each([
    ["vi", "Anh dậy đúng giờ 5 ngày liền rồi đó. Tối nay 22:30 em nhắc chồng yêu đi ngủ nha."],
    [
      "en",
      "You have woken up on time 5 days in a row. Tonight at 22:30 I will remind you to go to bed, honey.",
    ],
  ])("answers in %s with the canvas sentence", async (locale, text) => {
    const data = await ask({ screen: "routines", facts, locale });
    expect(data).toEqual({ text, source: "model" });
  });

  it.each([
    ["vi", "Anh dậy đúng giờ 1 ngày liền rồi đó. Tối nay 21:45 em nhắc chồng yêu đi ngủ nha."],
    [
      "en",
      "You have woken up on time 1 day in a row. Tonight at 21:45 I will remind you to go to bed, honey.",
    ],
  ])("takes the numbers from the facts in %s", async (locale, text) => {
    const other = { wakeStreak: 1, bedtimeReminder: "21:45" };
    const data = await ask({ screen: "routines", facts: other, locale });
    expect(data).toEqual({ text, source: "model" });
  });

  it.each([
    ["vi", "Tối nay 22:30 em nhắc chồng yêu đi ngủ nha."],
    ["en", "Tonight at 22:30 I will remind you to go to bed, honey."],
  ])("does not praise an empty streak in %s", async (locale, text) => {
    const data = await ask({ screen: "routines", facts: { ...facts, wakeStreak: 0 }, locale });
    expect(data).toEqual({ text, source: "model" });
  });

  it.each([
    ["a missing streak", { bedtimeReminder: "22:30" }],
    ["a missing reminder", { wakeStreak: 5 }],
    ["a fractional streak", { ...facts, wakeStreak: 5.5 }],
    ["a negative streak", { ...facts, wakeStreak: -1 }],
    ["a reminder that is not a time", { ...facts, bedtimeReminder: "tonight" }],
  ])("returns the localized fallback for %s", async (_n, bad) => {
    const data = await ask({ screen: "routines", facts: bad, locale: "vi" });
    expect(data).toEqual({ text: "Em ở đây với anh nè.", source: "fallback" });
  });
});

describe("demo remark provider, calendar connection screen", () => {
  it.each([
    [
      "en",
      "Once connected, our schedule shows up on your phone right away. I only write to the My Wife calendar.",
    ],
    [
      "vi",
      "Kết nối xong là lịch của mình hiện luôn trên điện thoại anh đó. Em chỉ ghi vào lịch My Wife thôi nha.",
    ],
  ])("answers the schedule-calendar screen in %s with the fixed sentence", async (locale, text) => {
    const data = await ask({ screen: "schedule-calendar", facts: {}, locale });
    expect(data).toEqual({ text, source: "model" });
  });
});
