import type { SheetsClient } from "./sheet-sync";

export type ExportKind = "timetable" | "history";

export type ExportBlock = {
  id: string;
  kind: "block" | "routine";
  title: string;
  startsAt: string;
  endsAt: string;
};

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

export type SheetExportDeps = {
  /** Only create and write exist on this port: an export is never read back. */
  client: SheetsClient;
  /** Null when the link is unusable: no Google call is made. */
  accessToken(userId: string): Promise<string | null>;
  folderId(userId: string): Promise<string | undefined>;
  /** The schedule source (blocks and routines). */
  timetable(userId: string): Promise<ExportBlock[]>;
  /** Reads `GET /budget/history/export` from the budget service. */
  history(userId: string): Promise<ExportHistory>;
  labels(key: string): string;
};

export type ExportResult =
  | { ok: true; spreadsheetRef: string }
  | { ok: false; reason: "not_linked" };

/** On-demand one-way export to a new spreadsheet (spec 41 section 2, exports). */
export class SheetExportService {
  constructor(private readonly deps: SheetExportDeps) {}

  async export(userId: string, kind: ExportKind): Promise<ExportResult> {
    const token = await this.deps.accessToken(userId);
    if (!token) return { ok: false, reason: "not_linked" };
    const l = this.deps.labels;
    const tabs: Record<string, string[][]> =
      kind === "timetable" ? await this.timetableTabs(userId) : await this.historyTabs(userId);
    const names = Object.keys(tabs);
    const ref = await this.deps.client.createSpreadsheet(token, {
      title: l(`sync.export.${kind}`),
      tabs: names,
      folderId: await this.deps.folderId(userId),
    });
    for (const name of names) await this.deps.client.writeTab(token, ref, name, tabs[name]!);
    return { ok: true, spreadsheetRef: ref };
  }

  private async timetableTabs(userId: string) {
    const l = this.deps.labels;
    const blocks = await this.deps.timetable(userId);
    return {
      [l("sync.export.timetable")]: [
        ["title", "kind", "startsAt", "endsAt"].map((c) => l(`sync.export.col.${c}`)),
        ...blocks.map((b) => [b.title, b.kind, b.startsAt, b.endsAt]),
      ],
    };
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
