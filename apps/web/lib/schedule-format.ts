import { translate, type Locale } from "./i18n";
import { LunarRangeError, solarToLunar } from "./lunar";
import { weekDaysOf, weekdayKey } from "./schedule-screen";
import type { Weekday } from "@my-wife/contracts";

const tag = (locale: Locale) => (locale === "vi" ? "vi-VN" : "en-GB");

function part(locale: Locale, day: string, opts: Intl.DateTimeFormatOptions, type: string) {
  const parts = new Intl.DateTimeFormat(tag(locale), { ...opts, timeZone: "UTC" }).formatToParts(
    new Date(`${day}T00:00:00.000Z`),
  );
  return parts.find((p) => p.type === type)?.value ?? "";
}

/** The month name of a day; lower case inside a sentence in Vietnamese. */
export const monthName = (locale: Locale, day: string) => {
  const name = part(locale, day, { month: "long" }, "month");
  return locale === "vi" ? name.toLocaleLowerCase("vi-VN") : name;
};

/** Weekday, day and month, for example "Saturday, 28 November". */
export function dayTitle(locale: Locale, day: string): string {
  const weekday = part(locale, day, { weekday: "long" }, "weekday");
  const date = part(locale, day, { day: "numeric" }, "day");
  const capital = weekday.charAt(0).toLocaleUpperCase(tag(locale)) + weekday.slice(1);
  return `${capital}, ${date} ${monthName(locale, day)}`;
}

/** A number with its ordinal text from the locale files (for example "20th" in English). */
export function ordinal(locale: Locale, n: number): string {
  const rule = new Intl.PluralRules("en", { type: "ordinal" }).select(n);
  return translate(locale, `schedule.ordinal.${rule}`, { n });
}

/** "lunar 20th of the 10th month"; empty outside the supported lunar years. */
export function lunarTitle(locale: Locale, day: string): string {
  try {
    const l = solarToLunar(day);
    return translate(locale, "schedule.lunar_date", {
      day: ordinal(locale, l.day),
      month: ordinal(locale, l.month),
    });
  } catch (error) {
    if (error instanceof LunarRangeError) return "";
    throw error;
  }
}

/** "Week 23 – 29 November" (the seven days of the week that holds `day`). */
export function weekLabel(locale: Locale, day: string, startDay: Weekday): string {
  const days = weekDaysOf(day, startDay);
  const first = days[0] as string;
  const last = days[6] as string;
  const params = {
    from: Number(first.slice(8)),
    to: Number(last.slice(8)),
    fromMonth: monthName(locale, first),
    month: monthName(locale, last),
  };
  return translate(
    locale,
    first.slice(5, 7) === last.slice(5, 7) ? "schedule.week.label" : "schedule.week.label_span",
    params,
  );
}

/** "November 2026 · lunar months 9 and 10" for the month of `day`. */
export function monthTitle(locale: Locale, day: string): string {
  const first = `${day.slice(0, 7)}-01`;
  const lastDay = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0))
    .toISOString()
    .slice(0, 10);
  const title = translate(locale, "schedule.month.title", {
    month: Number(day.slice(5, 7)),
    name: monthName(locale, first),
    year: Number(day.slice(0, 4)),
  });
  try {
    const a = solarToLunar(first).month;
    const b = solarToLunar(lastDay).month;
    return `${title} · ${translate(locale, a === b ? "schedule.month.lunar_one" : "schedule.month.lunar_two", { a, b })}`;
  } catch (error) {
    if (error instanceof LunarRangeError) return title;
    throw error;
  }
}

/** Lunar label of a month cell: "1/10" on the first, "15 · full moon" on the 15th, else the day. */
export function lunarCell(locale: Locale, day: string): { text: string; strong: boolean } {
  try {
    const l = solarToLunar(day);
    if (l.day === 1) return { text: `${l.day}/${l.month}${l.leap ? "L" : ""}`, strong: true };
    if (l.day === 15)
      return { text: translate(locale, "schedule.month.full_moon", { day: l.day }), strong: true };
    return { text: String(l.day), strong: false };
  } catch (error) {
    if (error instanceof LunarRangeError) return { text: "", strong: false };
    throw error;
  }
}

/** Short weekday label of a day: `calendar.weekday.mon` ... */
export const weekdayLabel = (locale: Locale, day: string) =>
  translate(locale, `calendar.weekday.${weekdayKey(day)}`);

/** "7 h 30" from minutes. */
export function focusText(locale: Locale, minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours > 0
    ? translate(locale, "schedule.review.focus_hm", {
        hours,
        minutes: String(rest).padStart(2, "0"),
      })
    : translate(locale, "schedule.review.focus_m", { minutes: rest });
}
