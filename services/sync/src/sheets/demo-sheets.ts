import type { LinkStore } from "../auth/google-auth";
import type { SheetsClient } from "./sheet-sync";

export type FakeSpreadsheet = { ref: string; title: string; tabs: Map<string, string[][]> };

export type FakeSheetsClient = SheetsClient & { spreadsheets(): FakeSpreadsheet[] };

/** In-memory stand-in for Google Sheets in the demo and tests; nothing leaves the machine. */
export function createFakeSheetsClient(): FakeSheetsClient {
  const sheets = new Map<string, FakeSpreadsheet>();
  return {
    async createSpreadsheet(_token, p) {
      const ref = `demo-sheet-${sheets.size + 1}`;
      sheets.set(ref, { ref, title: p.title, tabs: new Map(p.tabs.map((t) => [t, []])) });
      return ref;
    },
    async writeTab(_token, ref, tab, rows) {
      const sheet = sheets.get(ref);
      if (!sheet) throw new Error("spreadsheet_not_found");
      sheet.tabs.set(
        tab,
        rows.map((r) => [...r]),
      );
    },
    spreadsheets: () => [...sheets.values()],
  };
}

/** Demo state: Google Sheets linked, without any token material. */
export async function seedDemoSheetsLink(deps: {
  links: LinkStore;
  userId: string;
}): Promise<void> {
  await deps.links.put({
    userId: deps.userId,
    target: "sheets",
    state: "ready",
    pendingState: null,
    refreshTokenEnc: null,
    lastSyncedAt: null,
    maskTitles: false,
  });
}
