import { describe, expect, it } from "vitest";
import { SETTINGS } from "@my-wife/contracts";
import { createApp, SheetExportService, type SheetsClient, type ExportHistory } from "../src";

const HISTORY: ExportHistory = {
  weeks: [
    {
      cycleId: "c1",
      weekIndex: 2,
      firstDay: "2026-12-08",
      plannedVnd: 700000,
      spentVnd: 800000,
      overLimitVnd: 100000,
      penaltyVnd: 50000,
    },
  ],
  cycles: [
    {
      cycleId: "c1",
      sequence: 1,
      firstDay: "2026-12-01",
      state: "running",
      weeksClosed: 1,
      weeks: 4,
      plannedVnd: 700000,
      spentVnd: 800000,
      overLimitVnd: 100000,
      penaltyVnd: 50000,
    },
  ],
};
const BLOCKS = [
  {
    id: "b1",
    kind: "block" as const,
    title: "Write",
    startsAt: "2026-12-08T02:00:00Z",
    endsAt: "2026-12-08T03:00:00Z",
  },
];

function setup(token: string | null = "tok") {
  const calls: string[] = [];
  const cells = new Map<string, string[][]>();
  // The client port has no read method at all: an export can only write.
  const client: SheetsClient = {
    createSpreadsheet: async (_t, p) => {
      calls.push(`create:${p.title}:${p.tabs.join("|")}`);
      return `sheet-${calls.length}`;
    },
    writeTab: async (_t, ref, tab, rows) => {
      calls.push(`write:${ref}`);
      cells.set(`${ref}:${tab}`, rows);
    },
  };
  const svc = new SheetExportService({
    client,
    accessToken: async () => token,
    folderId: async () => "f1",
    timetable: async () => BLOCKS,
    history: async () => HISTORY,
    labels: (k) => k,
  });
  return { svc, calls, cells };
}

describe("on-demand sheet export", () => {
  it("writes the timetable to a new sheet and nothing else", async () => {
    const { svc, calls, cells } = setup();
    const r = await svc.export("u1", "timetable");
    expect(r).toEqual({ ok: true, spreadsheetRef: "sheet-1" });
    expect(calls).toEqual(["create:sync.export.timetable:sync.export.timetable", "write:sheet-1"]);
    expect(cells.get("sheet-1:sync.export.timetable")).toContainEqual([
      "Write",
      "block",
      "2026-12-08T02:00:00Z",
      "2026-12-08T03:00:00Z",
    ]);
  });

  it("writes the budget history with a week tab and a cycle tab", async () => {
    const { svc, cells } = setup();
    await svc.export("u1", "history");
    expect(cells.get("sheet-1:sync.export.history_weeks")).toContainEqual([
      "c1",
      "2",
      "2026-12-08",
      "700000",
      "800000",
      "100000",
      "50000",
    ]);
    expect(cells.get("sheet-1:sync.export.history_cycles")?.length).toBe(2);
  });

  it("makes no Google call without a usable link", async () => {
    const { svc, calls } = setup(null);
    expect(await svc.export("u1", "history")).toEqual({ ok: false, reason: "not_linked" });
    expect(calls).toEqual([]);
  });

  it("serves POST /sync/export and requires a user", async () => {
    const { svc, cells } = setup();
    const app = createApp({ logLevel: "silent", uiLanguage: "en" } as never, { exporter: svc });
    const bad = await app.inject({ method: "POST", url: "/sync/export", payload: { kind: "x" } });
    expect(bad.statusCode).toBe(401);
    const ok = await app.inject({
      method: "POST",
      url: "/sync/export",
      headers: { "x-user-id": "u1" },
      payload: { kind: "timetable" },
    });
    expect(ok.statusCode).toBe(200);
    expect(cells.size).toBe(1);
    const wrong = await app.inject({
      method: "POST",
      url: "/sync/export",
      headers: { "x-user-id": "u1" },
      payload: { kind: "x" },
    });
    expect(wrong.statusCode).toBe(400);
    await app.close();
  });

  it("answers 409 not_linked over HTTP when there is no token", async () => {
    const { svc, calls } = setup(null);
    const app = createApp({ logLevel: "silent", uiLanguage: "en" } as never, { exporter: svc });
    const res = await app.inject({
      method: "POST",
      url: "/sync/export",
      headers: { "x-user-id": "u1" },
      payload: { kind: "history" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("not_linked");
    expect(calls).toEqual([]);
    await app.close();
  });

  it("keeps the read-back setting in the registry", () => {
    expect(SETTINGS["sync.sheet_readback_enabled"]).toBeDefined();
  });
});
