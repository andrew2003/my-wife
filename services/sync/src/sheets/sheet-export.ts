import type { SheetExport, SheetExportKind, WeeklyReview } from "@my-wife/contracts";
import type { ExportDay } from "./export-sources";
import { ExportSourceError } from "./export-sources";
import type { SheetsClient } from "./sheet-sync";

export type ExportWeek = {
  cycleId: string;
  weekIndex: number;
  firstDay: string;
  plannedVnd: number;
  spentVnd: number;
  overLimitVnd: number;
  penaltyVnd: number;
};

export type ExportCycle = {
  cycleId: string;
  sequence: number;
  firstDay: string;
  state: string;
  weeksClosed: number;
  weeks: number;
  plannedVnd: number;
  spentVnd: number;
  overLimitVnd: number;
  penaltyVnd: number;
};

/** The body of `GET /budget/history/export`. */
export type ExportHistory = { weeks: ExportWeek[]; cycles: ExportCycle[] };

/** The part of the weekly review that goes into the sheet. */
export type ExportReview = Pick<WeeklyReview, "firstDay" | "open"> & {
  tasks: Omit<WeeklyReview["tasks"], "perDay">;
  late: WeeklyReview["late"];
  focus: WeeklyReview["focus"];
  faults: Pick<WeeklyReview["faults"], "totalPoints" | "scaleMax" | "cleanWeekStreak">;
  spending: Pick<WeeklyReview["spending"], "spentVnd" | "overspentExcessVnd">;
};

export type ExportTimetable = {
  /** Today in the user's time zone. */
  today: ExportDay;
  /** The seven days of the week that holds today. */
  week: ExportDay[];
  review: ExportReview | null;
};

export type ExportRecord = { ref: string; exportedAt: string };

/** Mapping `user + kind -> spreadsheet ref`, so a later export overwrites the same file. */
export interface SheetExportStore {
  get(userId: string, kind: SheetExportKind): Promise<ExportRecord | undefined>;
  put(userId: string, kind: SheetExportKind, record: ExportRecord): Promise<void>;
}

export class InMemorySheetExportStore implements SheetExportStore {
  private rows = new Map<string, ExportRecord>();
  async get(userId: string, kind: SheetExportKind) {
    return this.rows.get(`${userId}:${kind}`);
  }
  async put(userId: string, kind: SheetExportKind, record: ExportRecord) {
    this.rows.set(`${userId}:${kind}`, { ...record });
  }
}

export type SheetExportDeps = {
  /** Only create and write exist on this port: an export is never read back. */
  client: SheetsClient;
  store: SheetExportStore;
  /** Null when the link is unusable: no Google call is made. */
  accessToken(userId: string): Promise<string | null>;
  folderId(userId: string): Promise<string | undefined>;
  /** Day blocks and weekly review, read from the schedule service. */
  timetable(userId: string): Promise<ExportTimetable>;
  /** Reads `GET /budget/history/export` from the budget service. */
  history(userId: string): Promise<ExportHistory>;
  labels(key: string): string;
  now(): Date;
};

export type ExportResult =
  | { ok: true; export: SheetExport }
  | { ok: false; reason: "not_linked" | "source_unavailable" | "export_failed" };

const linkOf = (ref: string) => `https://docs.google.com/spreadsheets/d/${encodeURIComponent(ref)}`;

const view = (kind: SheetExportKind, r: ExportRecord): SheetExport => ({
  kind,
  url: linkOf(r.ref),
  exportedAt: r.exportedAt,
});

/**
 * On-demand one-way export to one spreadsheet per user and kind (spec 41, ADR 0055). The
 * timetable tabs are overwritten; each history export adds its own tabs.
 */
export class SheetExportService {
  private readonly running = new Map<string, Promise<ExportResult>>();

  constructor(private readonly deps: SheetExportDeps) {}

  /** Exports of one user and kind run one after another, so only one spreadsheet is created. */
  export(userId: string, kind: SheetExportKind): Promise<ExportResult> {
    const key = `${userId}:${kind}`;
    const previous = this.running.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.run(userId, kind));
    this.running.set(key, next);
    const done = () => {
      if (this.running.get(key) === next) this.running.delete(key);
    };
    void next.then(done, done);
    return next;
  }

  async last(userId: string, kind: SheetExportKind): Promise<SheetExport | null> {
    const record = await this.deps.store.get(userId, kind);
    // A spreadsheet that was created but never fully written is not an export yet.
    return record?.exportedAt ? view(kind, record) : null;
  }

  private async run(userId: string, kind: SheetExportKind): Promise<ExportResult> {
    let tabs: Record<string, string[][]>;
    let token: string | null;
    try {
      token = await this.deps.accessToken(userId);
      if (!token) return { ok: false, reason: "not_linked" };
    } catch {
      return { ok: false, reason: "export_failed" };
    }
    try {
      tabs =
        kind === "timetable" ? await this.timetableTabs(userId) : await this.historyTabs(userId);
    } catch (e) {
      if (e instanceof ExportSourceError) return { ok: false, reason: "source_unavailable" };
      throw e;
    }
    try {
      const at = this.deps.now().toISOString();
      if (kind === "history") {
        // Budget keeps one cycle per user, so an earlier snapshot must not be overwritten.
        const stamp = at.slice(0, -1).replace("T", " ").replaceAll(":", ".");
        tabs = Object.fromEntries(
          Object.entries(tabs).map(([name, rows]) => [`${name} ${stamp}`, rows]),
        );
      }
      const names = Object.keys(tabs);
      let ref = (await this.deps.store.get(userId, kind))?.ref;
      if (!ref) {
        ref = await this.deps.client.createSpreadsheet(token, {
          title: this.deps.labels(`sync.export.${kind}`),
          tabs: names,
          folderId: await this.deps.folderId(userId),
        });
        // Remembered before writing, so a failed write is retried on the same spreadsheet.
        await this.deps.store.put(userId, kind, { ref, exportedAt: "" });
      }
      for (const name of names) await this.deps.client.writeTab(token, ref, name, tabs[name]!);
      const record = { ref, exportedAt: at };
      await this.deps.store.put(userId, kind, record);
      return { ok: true, export: view(kind, record) };
    } catch {
      // The Google error may carry request details; it is never passed on or logged.
      return { ok: false, reason: "export_failed" };
    }
  }

  private async timetableTabs(userId: string) {
    const l = this.deps.labels;
    const t = await this.deps.timetable(userId);
    const head = ["date", "start", "end", "title", "kind", "monitored", "state", "minutesLate"].map(
      (c) => l(`sync.export.col.${c}`),
    );
    const rows = (d: ExportDay): string[][] => {
      if (d.dayOff) return [[d.date, l("sync.export.day_off")]];
      return d.blocks.map((b) => [
        d.date,
        b.start,
        b.end,
        b.name,
        l(`sync.export.type.${b.type}`),
        l(b.monitored ? "sync.export.yes" : "sync.export.no"),
        l(`sync.export.state.${b.occurrence.state}`),
        b.occurrence.minutesLate === null ? "" : String(b.occurrence.minutesLate),
      ]);
    };
    return {
      [l("sync.export.tab_day")]: [head, ...rows(t.today)],
      [l("sync.export.tab_week")]: [head, ...t.week.flatMap(rows)],
      [l("sync.export.tab_review")]: this.reviewRows(t.review),
    };
  }

  private reviewRows(review: ExportReview | null): string[][] {
    const l = this.deps.labels;
    if (!review) return [[l("sync.export.review.none")]];
    const { tasks, faults, spending } = review;
    const row = (key: string, value: string | number) => [
      l(`sync.export.review.${key}`),
      String(value),
    ];
    return [
      row("firstDay", review.firstDay),
      row("open", l(review.open ? "sync.export.yes" : "sync.export.no")),
      row("planned", tasks.planned),
      row("completed", tasks.completed),
      row("carried", tasks.carried),
      row("unfinished", tasks.open),
      row("late", review.late.count),
      row("focusMinutes", review.focus.minutes),
      row("faultPoints", `${faults.totalPoints} / ${faults.scaleMax}`),
      row("cleanWeeks", faults.cleanWeekStreak),
      row("spentVnd", spending.spentVnd),
      row("overspentVnd", spending.overspentExcessVnd),
      [],
      [l("sync.export.review.completedDay"), l("sync.export.review.completedTask")],
      ...tasks.completedTasks.map((t) => [t.day, t.title]),
    ];
  }

  private async historyTabs(userId: string) {
    const l = this.deps.labels;
    const h = await this.deps.history(userId);
    const money = ["plannedVnd", "spentVnd", "overLimitVnd", "penaltyVnd"] as const;
    const head = (cols: string[]) => cols.map((c) => l(`sync.export.col.${c}`));
    return {
      [l("sync.export.history_weeks")]: [
        head(["cycleId", "weekIndex", "firstDay", ...money]),
        ...h.weeks.map((w) => [
          w.cycleId,
          String(w.weekIndex),
          w.firstDay,
          ...money.map((m) => String(w[m])),
        ]),
      ],
      [l("sync.export.history_cycles")]: [
        head(["cycleId", "sequence", "firstDay", "state", "weeksClosed", "weeks", ...money]),
        ...h.cycles.map((c) => [
          c.cycleId,
          String(c.sequence),
          c.firstDay,
          c.state,
          String(c.weeksClosed),
          String(c.weeks),
          ...money.map((m) => String(c[m])),
        ]),
      ],
    };
  }
}
