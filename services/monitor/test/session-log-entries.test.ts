import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, SessionSummaryResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createSessionOutcomeReader } from "../src/readers";
import en from "../src/locales/en.json";
import vi from "../src/locales/vi.json";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-18T03:00:00.000Z");
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const TAB_AWAY = SETTINGS["monitor.tab_away_seconds"].default;
const SILENT = SETTINGS["monitor.urgent_silent_fault_after_seconds"].default;

type Outcome = {
  endedAt: string | null;
  plannedEndAt: string;
  pomodoroIndex: number;
  pomodoroCount: number;
  stopReason: string | null;
  endedByCarryOver?: boolean;
};
type Fault = { points: number; signalRef?: string };

/** `faults` gets the signal ref of the first ticket, so a fault can point at it. */
async function setup(
  opts: { outcome?: Outcome | "down"; faults?: (ticketRef: string) => Fault[] } = {},
) {
  let nowMs = T0;
  const app: Awaited<ReturnType<typeof createApp>> = await createApp(config, {
    now: () => new Date(nowMs),
    publish: () => undefined,
    sendUrgent: async () => undefined,
    readSessionFaults: async () =>
      opts.faults?.(app.monitorState.tickets.all()[0]?.signalRef ?? "") ?? [],
    readSessionOutcome: async () => {
      if (opts.outcome === "down" || !opts.outcome) throw new Error("schedule down");
      return opts.outcome;
    },
  });
  const call = (method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url, headers: { "x-user-id": "u1" }, payload });
  const sessionId = (
    await call("POST", "/sessions/start", { taskId: "t1", profile: "camera", deviceId: "d" })
  ).json().data.sessionId as string;
  const setNow = (sec: number) => void (nowMs = T0 + sec * 1000);
  const summary = async () => {
    const body = SessionSummaryResponseSchema.parse(
      (await call("GET", `/sessions/${sessionId}/summary`)).json(),
    );
    if (!body.ok) throw new Error("expected ok");
    return body.data;
  };
  const tabAway = async () => {
    await call("POST", "/heartbeat", {
      sessionId,
      sentAt: iso(100),
      events: [
        { type: "tab_away", startedAt: iso(0), endedAt: iso(TAB_AWAY + 5), confidence: 0.9 },
      ],
    });
  };
  return { app, call, sessionId, setNow, summary, tabAway };
}

const planned = iso(1500);
const outcomes: [string, Outcome, string, Record<string, string | number>][] = [
  [
    "a pomodoro finishes, more follow",
    {
      endedAt: planned,
      plannedEndAt: planned,
      pomodoroIndex: 1,
      pomodoroCount: 3,
      stopReason: null,
    },
    "pomodoro_finished",
    { pomodoroIndex: 1, pomodoroCount: 3 },
  ],
  [
    "the last pomodoro finishes",
    {
      endedAt: planned,
      plannedEndAt: planned,
      pomodoroIndex: 3,
      pomodoroCount: 3,
      stopReason: null,
    },
    "all_pomodoros_finished",
    { pomodoroIndex: 3, pomodoroCount: 3 },
  ],
  [
    "the user finishes early",
    {
      endedAt: iso(600),
      plannedEndAt: planned,
      pomodoroIndex: 1,
      pomodoroCount: 3,
      stopReason: null,
    },
    "finished_early",
    {},
  ],
  [
    "a forced carry cuts the pomodoro short",
    {
      endedAt: iso(600),
      plannedEndAt: planned,
      pomodoroIndex: 1,
      pomodoroCount: 3,
      stopReason: null,
      endedByCarryOver: true,
    },
    "session_ended",
    {},
  ],
  [
    "the user stops with a reason",
    {
      endedAt: iso(600),
      plannedEndAt: planned,
      pomodoroIndex: 1,
      pomodoroCount: 3,
      stopReason: "interruption",
    },
    "stopped_with_reason",
    { reasonKind: "interruption" },
  ],
  [
    "leave is asked in the break, more follow",
    {
      endedAt: planned,
      plannedEndAt: planned,
      pomodoroIndex: 1,
      pomodoroCount: 3,
      stopReason: "interruption",
    },
    "pomodoro_finished",
    { pomodoroIndex: 1, pomodoroCount: 3 },
  ],
  [
    "leave is asked in the break after the last pomodoro",
    {
      endedAt: planned,
      plannedEndAt: planned,
      pomodoroIndex: 3,
      pomodoroCount: 3,
      stopReason: "interruption",
    },
    "all_pomodoros_finished",
    { pomodoroIndex: 3, pomodoroCount: 3 },
  ],
];

describe("session end entry", () => {
  it.each(outcomes)("%s", async (_name, outcome, kind, params) => {
    const s = await setup({ outcome });
    s.setNow(1600);
    await s.call("POST", `/sessions/${s.sessionId}/end`);
    const data = await s.summary();
    const last = data.log.at(-1)!;
    expect(last.kind).toBe(kind);
    expect(last.at).toBe(outcome.endedAt);
    expect(last.params).toMatchObject(params);
    expect(data.log.filter((l) => l.kind === "session_ended")).toHaveLength(
      kind === "session_ended" ? 1 : 0,
    );
    expect(en).toHaveProperty([last.messageKey]);
    expect(vi).toHaveProperty([last.messageKey]);
  });

  it("falls back to session_ended while schedule cannot be asked", async () => {
    const s = await setup({ outcome: "down" });
    s.setNow(200);
    await s.call("POST", `/sessions/${s.sessionId}/end`);
    expect((await s.summary()).log.at(-1)!.kind).toBe("session_ended");
  });
});

describe("fault points on reason and silence entries", () => {
  const MATCH = "MATCH";
  const table: [string, Fault[], number][] = [
    ["the matching fault has points", [{ points: 3, signalRef: MATCH }], 3],
    ["only another fault has points", [{ points: 5, signalRef: "other" }], 0],
    ["rules has no fault", [], 0],
    [
      "two faults share the ref",
      [
        { points: 1, signalRef: MATCH },
        { points: 2, signalRef: MATCH },
      ],
      3,
    ],
  ];
  const faultsFor = (rows: Fault[]) => (ref: string) =>
    rows.map((f) => ({ ...f, signalRef: f.signalRef === MATCH ? ref : f.signalRef }));

  it.each(table)("reason entry: %s", async (_n, rows, expected) => {
    const s = await setup({ faults: faultsFor(rows) });
    s.setNow(100);
    await s.tabAway();
    const ticket = s.app.monitorState.tickets.all()[0]!;
    const res = await s.call("POST", "/reasons", { ticketId: ticket.id, kind: "water" });
    expect(res.statusCode).toBe(200);
    const entry = (await s.summary()).log.find((l) => l.kind === "reason_given")!;
    expect(entry.faultPoints).toBe(expected);
  });

  it.each(table)("silence entry: %s", async (_n, rows, expected) => {
    const s = await setup({ faults: faultsFor(rows) });
    s.setNow(100);
    await s.tabAway();
    const ticket = s.app.monitorState.tickets.all()[0]!;
    ticket.state = "expired";
    ticket.expiredAt = iso(100 + SILENT);
    const silence = (await s.summary()).log.find((l) => l.kind === "silence")!;
    expect(silence.at).toBe(iso(100 + SILENT));
    expect(silence.faultPoints).toBe(expected);
    expect(en).toHaveProperty([silence.messageKey]);
    expect(vi).toHaveProperty([silence.messageKey]);
  });
});

describe("reading how a session ended", () => {
  it.each([true, undefined])("keeps the carry-over mark of schedule (%s)", async (mark) => {
    const session = {
      endedAt: iso(600),
      plannedEndAt: planned,
      pomodoroIndex: 1,
      pomodoroCount: 3,
      stopReason: null,
      ...(mark ? { endedByCarryOver: mark } : {}),
    };
    const read = createSessionOutcomeReader(
      "http://schedule",
      (async () => new Response(JSON.stringify({ ok: true, data: { session } }))) as typeof fetch,
    );

    expect((await read("u1", "s1")).endedByCarryOver).toBe(mark);
  });
});
