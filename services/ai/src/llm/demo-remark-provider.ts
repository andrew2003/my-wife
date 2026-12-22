import type { Locale } from "@my-wife/contracts";
import { renderMessage } from "../i18n";
import { FakeLlmProvider } from "./fake-provider";
import type { LlmProvider, LlmRequest, LlmResponse } from "./provider";

type Facts = Record<string, unknown>;
type Sentence = (facts: Facts, locale: Locale) => string | undefined;

/** Lower-cases the title of the next block so it reads inside a sentence. */
function inline(title: unknown, locale: Locale): string | undefined {
  return typeof title === "string" && title.trim() !== ""
    ? title.trim().toLocaleLowerCase(locale)
    : undefined;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Budget artboard: the share of the week limit used and the expenses still without a category. */
function budgetSentence(facts: Facts, locale: Locale): string | undefined {
  const { weekPercent, unknownCount, unknownVnd } = facts;
  if (!isCount(weekPercent) || !isCount(unknownCount) || !isCount(unknownVnd)) return undefined;
  // The canvas only praises a week that is within its limit.
  if (weekPercent >= 100) return undefined;
  const say = (key: string, params: Record<string, string | number>): string =>
    renderMessage({ key, params }, locale);
  const week = say("ai.remark.budget.week", { percent: weekPercent });
  if (unknownCount === 0) return week;
  // Amounts on screen are grouped with dots in both locales (40.000 ₫).
  const amount = new Intl.NumberFormat("vi-VN").format(unknownVnd);
  const key = unknownCount === 1 ? "unknown_one" : "unknown_many";
  return `${week} ${say(`ai.remark.budget.${key}`, { count: unknownCount, amount })}`;
}

const isClockTime = (value: unknown): value is string =>
  typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

/** Routines artboard: the wake-up on-time streak in days and tonight's bedtime reminder. */
function routinesSentence(facts: Facts, locale: Locale): string | undefined {
  const { wakeStreak, bedtimeReminder } = facts;
  if (!isCount(wakeStreak) || !isClockTime(bedtimeReminder)) return undefined;
  const say = (key: string, params: Record<string, string | number>): string =>
    renderMessage({ key, params }, locale);
  const bedtime = say("ai.remark.routines.bedtime", { time: bedtimeReminder });
  // There is nothing to praise before the first day on time.
  if (wakeStreak === 0) return bedtime;
  const key = wakeStreak === 1 ? "streak_one" : "streak_many";
  return `${say(`ai.remark.routines.${key}`, { count: wakeStreak })} ${bedtime}`;
}

/** The canvas sentence of each screen, filled from the request facts. */
const SENTENCES: Record<string, Sentence> = {
  // Dashboard artboard: the start of the next monitored block, an hour (9) or a time (14:30).
  home: (facts, locale) => {
    const start = facts.nextStart;
    if (typeof start !== "number" && typeof start !== "string") return undefined;
    if (locale === "en") {
      return `You are up, honey? I have arranged today's schedule, we start at ${start}.`;
    }
    const time = typeof start === "number" ? `${start} giờ` : start;
    return `Anh yêu dậy rồi à? Em xếp lịch hôm nay xong rồi nè, ${time} mình bắt đầu nha.`;
  },
  budget: budgetSentence,
  routines: routinesSentence,
  // To do artboard: a fixed sentence, it needs no facts.
  todo: (_facts, locale) => renderMessage({ key: "ai.remark.todo", params: {} }, locale),
  // Messages artboard: a fixed sentence, it needs no facts.
  inbox: (_facts, locale) => renderMessage({ key: "ai.remark.inbox", params: {} }, locale),
  // Calendar connection artboard: a fixed sentence, it needs no facts.
  "schedule-calendar": (_facts, locale) =>
    renderMessage({ key: "ai.remark.schedule_calendar", params: {} }, locale),
  // Schedule artboard: tasks today and the block after the running one.
  schedule: (facts, locale) => {
    const count = facts.tasksToday;
    const next = inline(facts.nextBlock, locale);
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || !next) {
      return undefined;
    }
    return locale === "vi"
      ? `Hôm nay anh có ${count} việc. Xong khối làm việc sâu là mình ${next} nha chồng yêu.`
      : `You have ${count} tasks today. After the deep work block we have ${next}, honey.`;
  },
};

/**
 * Demo only: answers a companion remark request with the canvas sentence of the screen, so the
 * built screens match the design board without a model. Anything that is not a remark request
 * goes to the base provider. An unknown screen or unusable facts make the call fail, which the
 * remark service turns into the localized fallback sentence. Never wired outside the demo.
 */
export function createDemoRemarkProvider(base: LlmProvider = new FakeLlmProvider()): LlmProvider {
  return {
    id: "demo-remarks",
    async complete(request: LlmRequest): Promise<LlmResponse> {
      const instruction = renderMessage(
        { key: "ai.remark.instruction", params: {} },
        request.locale,
      );
      if (!request.system.includes(instruction)) return base.complete(request);
      const parsed = JSON.parse(request.userText) as { screen?: string; facts?: Facts };
      const text = SENTENCES[parsed.screen ?? ""]?.(parsed.facts ?? {}, request.locale);
      if (text === undefined) throw new Error("no demo remark for this screen");
      return { text, toolCalls: [] };
    },
  };
}
