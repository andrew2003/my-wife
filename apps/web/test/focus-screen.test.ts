import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  GiveReasonRequestSchema,
  SessionSummaryResponseSchema,
  StartSessionRequestSchema,
  StopSessionRequestSchema,
  TaskStateSchema,
  TicketSignalSchema,
} from "@my-wife/contracts";
import en from "../locales/en.json";
import vi_ from "../locales/vi.json";
import {
  cameraView,
  cardNumbers,
  clockHalt,
  finishEarlyTask,
  focusState,
  frozenRemaining,
  loadFocusBlock,
  loadFocusTarget,
  loadFocusSettings,
  loadRestart,
  loadSummary,
  loadTaskOpen,
  logLine,
  pickBlock,
  sessionLog,
  type FocusTarget,
  stateView,
  startSession,
  stopWithReason,
  usesCamera,
  type FocusBlock,
} from "../lib/focus-screen";
import { hasOwnHeader } from "../lib/nav";
import { FocusSessionView } from "../components/focus-session-view";
import {
  loadFocusSession,
  sessionPercent,
  signalRows,
  type FocusSession,
} from "../lib/focus-session";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const TASK = "0190a0a0-0000-7000-8000-000000000002";
const SID = "0190a0a0-0000-7000-8000-000000000001";
const NOW = Date.parse("2026-11-28T02:35:00.000Z");

const block = (over: Record<string, unknown> = {}, occ: Record<string, unknown> = {}) => ({
  id: "row",
  start: "09:00",
  end: "10:30",
  name: "Deep work block",
  type: "task",
  displayType: "work",
  monitored: true,
  repeatDays: [],
  locked: false,
  pendingChange: null,
  occurrence: {
    id: TASK,
    state: "in_progress",
    startsAt: "2026-11-28T02:00:00.000Z",
    endsAt: "2026-11-28T03:30:00.000Z",
    minutesLate: null,
    routine: null,
    pomodoroIndex: 1,
    pomodoroCount: 3,
    ...occ,
  },
  ...over,
});
const dayBody = (blocks: unknown[]) => ({
  ok: true,
  data: { date: "2026-11-28", dayOff: false, blocks },
});

const SESSION: FocusSession = {
  id: SID,
  taskId: TASK,
  startedAtMs: NOW,
  endsAtMs: NOW + 25 * 60_000,
  remainingSeconds: 25 * 60,
  pause: null,
  durationMinutes: 25,
  phase: "work",
  breakMinutes: 5,
  monitoringPaused: false,
  pomodoroIndex: 1,
  pomodoroCount: 3,
  serverOffsetMs: 0,
};

describe("state of the screen", () => {
  it("derives the six states the artboard draws", () => {
    const s = (over: Partial<FocusSession> | null, extra = {}) =>
      focusState({
        session: over === null ? null : { ...SESSION, ...over },
        away: false,
        ...extra,
      });
    expect(s(null)).toBe("idle");
    expect(s({})).toBe("focusing");
    expect(s({ pause: { endsAtMs: NOW + 1 } })).toBe("paused");
    expect(s({ phase: "break" })).toBe("break");
    expect(s({ phase: "done" })).toBe("ended");
    expect(s({}, { away: true })).toBe("away");
    expect(s(null, { away: true })).toBe("idle");
    expect(s(null, { blockEnded: true })).toBe("ended");
    expect(s({}, { blockEnded: true })).toBe("focusing");
    expect(s({ phase: "done" }, { away: true })).toBe("ended");
  });

  it("chip, clock note and actions follow the table of the data map", () => {
    expect(stateView("idle", true)).toMatchObject({
      chip: "focus.state.idle",
      note: "focus.note.idle",
      actions: ["start"],
    });
    expect(stateView("focusing", true).actions).toEqual(["pause", "finish", "leave"]);
    expect(stateView("focusing", true)).toMatchObject({
      note: "focus.note.running",
    });
    expect(stateView("paused", true).actions).toEqual(["resume", "leave"]);
    expect(stateView("break", true).actions).toEqual(["resume", "leave"]);
    expect(stateView("break", true).chip).toBe("focus.state.break");
    expect(stateView("ended", true)).toMatchObject({
      actions: ["restart"],
      note: "focus.note.ended",
    });
    expect(stateView("away", true)).toMatchObject({
      actions: ["pause", "finish", "leave"],
    });
  });

  it("the camera chip follows what the camera measures, not the state", () => {
    const cam = (over: object) =>
      cameraView({ state: "focusing", reduced: false, live: true, presence: "yes", ...over });
    expect(cam({})).toMatchObject({ chip: "focus.camera.sees", tone: "success" });
    expect(cam({ presence: "no" })).toMatchObject({
      chip: "focus.camera.none",
      note: "focus.camera.note.none",
    });
    expect(cam({ state: "away", presence: "yes" }).chip).toBe("focus.camera.sees");
    expect(cam({ presence: "unknown" }).chip).toBe("focus.camera.off");
    expect(cam({ live: false }).chip).toBe("focus.camera.off");
    expect(cam({ state: "idle", live: false }).chip).toBe("focus.camera.off");
    expect(cam({ state: "paused" }).chip).toBe("focus.camera.paused");
    expect(cam({ state: "ended" }).chip).toBe("focus.camera.paused");
    expect(cam({ reduced: true })).toMatchObject({
      chip: "focus.camera.off",
      note: "focus.block.reduced",
    });
  });

  it("hides Start and Start a new session when the block cannot be started", () => {
    expect(stateView("idle", false).actions).toEqual([]);
    expect(stateView("ended", false).actions).toEqual([]);
  });
});

describe("picking the block", () => {
  const rows = [
    block({ name: "Done block" }, { id: "a", state: "done" }),
    block({ name: "Now" }, { id: "b", state: "in_progress" }),
    block({ name: "Later" }, { id: "c", state: "upcoming" }),
    block({ name: "Free", monitored: false }, { id: "d", state: "in_progress" }),
  ] as never[];
  it("takes the block of the task the link names", () => {
    expect(pickBlock(rows, "c")).toMatchObject({ startAllowed: true, block: { name: "Later" } });
  });
  it("marks a named block whose session already ended", () => {
    for (const state of ["done", "finished_early", "missed"]) {
      const r = [block({ name: "Over" }, { id: "z", state })] as never[];
      expect(pickBlock(r, "z")).toMatchObject({ startAllowed: false, ended: true });
    }
    expect(pickBlock(rows, "c")).toMatchObject({ ended: false });
  });
  it("takes the monitored block that is current", () => {
    expect(pickBlock(rows, null)).toMatchObject({ startAllowed: true, block: { name: "Now" } });
  });
  it("shows the next block with Start hidden when none is current (Q-0029)", () => {
    const later = rows.filter((r) => (r as unknown as { name: string }).name !== "Now");
    expect(pickBlock(later, null)).toMatchObject({
      startAllowed: false,
      block: { name: "Later" },
    });
  });
  it("is null with no monitored block left", () => {
    expect(pickBlock([rows[0]!, rows[3]!], null)).toBeNull();
    expect(pickBlock([], null)).toBeNull();
  });
});

describe("reads", () => {
  it("reads the day in the user's zone and the settings in one call each", async () => {
    const calls: string[] = [];
    const f = vi.fn(async (url: string) => {
      calls.push(url);
      if (url === "/api/settings") {
        return json(200, {
          ok: true,
          data: {
            values: {
              "calendar.time_zone": "Asia/Ho_Chi_Minh",
              "monitor.supervision_level": "no_camera",
              "schedule.pomodoro_work_minutes": 30,
            },
          },
        });
      }
      return json(200, dayBody([block()]));
    });
    const settings = await loadFocusSettings(f);
    expect(settings).toEqual({
      timeZone: "Asia/Ho_Chi_Minh",
      supervision: "no_camera",
      workMinutes: 30,
      breakMinutes: 5,
    });
    const res = await loadFocusBlock(null, new Date(NOW), settings, f);
    expect(res.status).toBe("ready");
    expect(calls).toContain("/api/timetable-rows/day/2026-11-28");
  });
  it("falls back to the registry defaults when settings cannot be read", async () => {
    const f = vi.fn(async () => json(500, {}));
    expect(await loadFocusSettings(f)).toEqual({
      timeZone: "Asia/Ho_Chi_Minh",
      supervision: "full",
      workMinutes: 25,
      breakMinutes: 5,
    });
  });
  it("reports a block whose session ended as ended, without Start", async () => {
    const s = { timeZone: "UTC", supervision: "full", workMinutes: 25, breakMinutes: 5 };
    const f = vi.fn(async () =>
      json(200, dayBody([block({}, { id: TASK, state: "finished_early" })])),
    );
    expect(await loadFocusBlock(TASK, new Date(NOW), s, f)).toMatchObject({
      status: "ready",
      startAllowed: false,
      block: { ended: true },
    });
  });
  it("is an error when the day cannot be read and empty when no block fits", async () => {
    const s = { timeZone: "UTC", supervision: "full", workMinutes: 25, breakMinutes: 5 };
    const bad = vi.fn(async () => json(500, {}));
    expect((await loadFocusBlock(null, new Date(NOW), s, bad)).status).toBe("error");
    const none = vi.fn(async () => json(200, dayBody([])));
    expect((await loadFocusBlock(null, new Date(NOW), s, none)).status).toBe("empty");
  });
  it("reads the summary and refuses an unavailable one", async () => {
    const body = {
      ok: true,
      data: {
        sessionId: SID,
        distractionCount: 2,
        faultPoints: 3,
        log: [
          {
            at: "2026-11-28T02:00:00.000Z",
            kind: "session_started",
            messageKey: "monitor.log.session_started",
            params: {},
          },
        ],
      },
    };
    expect(SessionSummaryResponseSchema.safeParse(body).success).toBe(true);
    const ok = await loadSummary(
      SID,
      vi.fn(async () => json(200, body)),
    );
    expect(ok).toMatchObject({ distractionCount: 2, faultPoints: 3 });
    const f = vi.fn(async (_url: string) =>
      json(503, { ok: false, error: { code: "monitor.summary_unavailable", message: "x" } }),
    );
    expect(await loadSummary(SID, f)).toBeNull();
    expect(f.mock.calls[0]![0]).toBe(`/api/monitor/sessions/${SID}/summary`);
  });
});

describe("actions", () => {
  const view = (over: Record<string, unknown> = {}) => ({
    ok: true,
    data: {
      session: {
        id: SID,
        taskId: TASK,
        startedAt: new Date(NOW).toISOString(),
        durationMinutes: 25,
        endedAt: null,
        plannedEndAt: new Date(NOW + 25 * 60_000).toISOString(),
        serverNow: new Date(NOW).toISOString(),
        remainingSeconds: 1500,
        pause: null,
        phase: "work",
        monitoringPaused: false,
        break: null,
        pomodoroIndex: 1,
        pomodoroCount: 3,
        ...over,
      },
    },
  });
  it("starts the work clock with the task id only; monitor follows from the event", async () => {
    const f = vi.fn(async () => json(200, view()));
    const res = await startSession(TASK, f, { now: () => NOW });
    expect(res).toMatchObject({ ok: true, session: { id: SID, pomodoroCount: 3 } });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/sessions/start");
    expect(init.method).toBe("POST");
    expect(StartSessionRequestSchema.parse(JSON.parse(init.body as string))).toEqual({
      taskId: TASK,
    });
  });
  it("reports a refused start with the generic line", async () => {
    const f = vi.fn(async () =>
      json(409, { ok: false, error: { code: "schedule.session_already_active", message: "x" } }),
    );
    expect(await startSession(TASK, f, { now: () => NOW })).toEqual({
      ok: false,
      messageKey: "focus.action_failed",
    });
  });
  it("stops a session with a reason from the contract", async () => {
    const f = vi.fn(async () => json(200, view({ endedAt: new Date(NOW).toISOString() })));
    expect(await stopWithReason(SID, "other", f)).toBe(true);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/sessions/${SID}/stop`);
    expect(StopSessionRequestSchema.parse(JSON.parse(init.body as string))).toEqual({
      reason: "other",
    });
    expect(
      await stopWithReason(
        SID,
        "other",
        vi.fn(async () => json(500, {})),
      ),
    ).toBe(false);
  });
  it("finishes early through the task route", async () => {
    const body = {
      ok: true,
      data: {
        task: {
          id: TASK,
          title: "Deep work block",
          day: "2026-11-28",
          window: null,
          estimatedMinutes: 75,
          energyLevel: null,
          definitionOfDone: null,
          monitoringProfile: "camera",
          kind: "desk",
          state: "done",
          carriedCount: 0,
          parentRecurrenceId: null,
        },
        session: null,
      },
    };
    const f = vi.fn(async () => json(200, body));
    expect(await finishEarlyTask(TASK, f)).toBe(true);
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe(`/api/tasks/${TASK}/finish-early`);
    expect(
      await finishEarlyTask(
        TASK,
        vi.fn(async () => json(409, {})),
      ),
    ).toBe(false);
  });
  it("finish early sends no content type without a body, which a server rejects", async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) =>
      json(200, {
        ok: true,
        data: {
          task: {
            id: TASK,
            title: "Deep work block",
            day: "2026-11-28",
            window: null,
            estimatedMinutes: 75,
            energyLevel: null,
            definitionOfDone: null,
            monitoringProfile: "camera",
            kind: "desk",
            state: "done",
            carriedCount: 0,
            parentRecurrenceId: null,
          },
          session: null,
        },
      }),
    );
    await finishEarlyTask(TASK, f);
    const init = f.mock.calls[0]![1];
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).has("content-type")).toBe(false);
  });
  it("sends only the four drawn reason kinds, with no text", () => {
    for (const kind of ["restroom", "interruption", "water", "other"]) {
      expect(GiveReasonRequestSchema.safeParse({ ticketId: SID, kind }).success).toBe(true);
    }
  });
});

describe("loadTaskOpen: may a finished session be followed by a new one", () => {
  const task = (state: string) => ({
    ok: true,
    data: {
      task: {
        id: TASK,
        title: "Deep work block",
        day: "2026-11-28",
        window: null,
        estimatedMinutes: 90,
        energyLevel: null,
        definitionOfDone: null,
        monitoringProfile: "camera",
        kind: "desk",
        state,
        carriedCount: 0,
        parentRecurrenceId: null,
      },
    },
  });
  const open: Record<string, boolean> = {
    planned: true,
    in_progress: true,
    done: false,
    skipped: false,
    carried: false,
    cancelled: false,
  };

  it.each(TaskStateSchema.options)("state %s", async (state) => {
    const f = vi.fn(async () => json(200, task(state)));
    expect(await loadTaskOpen(TASK, new Date(NOW), "UTC", f)).toBe(open[state]);
  });

  it("reads the task route", async () => {
    const f = vi.fn(async (_url: string) => json(200, task("in_progress")));
    await loadTaskOpen(TASK, new Date(NOW), "UTC", f);
    expect(f.mock.calls[0]?.[0]).toBe(`/api/tasks/${TASK}`);
  });

  it.each([
    [
      "a 404",
      async () =>
        json(404, { ok: false, error: { code: "schedule.task_not_found", message: "x" } }),
    ],
    ["an open task on a refused answer", async () => json(500, task("in_progress"))],
    ["an invalid body", async () => json(200, { ok: true, data: {} })],
    ["a body that is not JSON", async () => new Response("<html>", { status: 200 })],
    [
      "a network error",
      async () => {
        throw new Error("offline");
      },
    ],
  ])("is false on %s", async (_name, f) => {
    expect(await loadTaskOpen(TASK, new Date(NOW), "UTC", f)).toBe(false);
  });
});

describe("session log lines", () => {
  const entry = (kind: string, params = {}, faultPoints?: number) => ({
    at: "2026-11-28T02:05:09.000Z",
    kind,
    messageKey: `monitor.log.${kind}`,
    params,
    ...(faultPoints === undefined ? {} : { faultPoints }),
  });
  it("shows the local time and the text of the locale key", () => {
    const line = logLine(
      entry("pomodoro_finished", { pomodoroIndex: 1, pomodoroCount: 3 }) as never,
      "en",
      "Asia/Ho_Chi_Minh",
    );
    expect(line.time).toBe("09:05:09");
    expect(line.text).toBe("Finished pomodoro 1/3. Take a 5-minute break, then press Resume.");
    expect(line.tone).toBe("good");
  });
  it("names the points of a reason or a silence entry in the sentence", () => {
    const reason = logLine(
      entry("reason_given", { reasonKind: "restroom" }, 1) as never,
      "en",
      "UTC",
    );
    expect(reason.text).toBe(
      "You answered “Bathroom”: 1 fault point recorded (with a reason, counted lighter).",
    );
    expect(reason.tone).toBe("warn");
    const silence = logLine(entry("silence", {}, 2) as never, "en", "UTC");
    expect(silence.text).toBe("No answer in time: 2 fault points recorded (silent).");
    expect(silence.tone).toBe("bad");
    expect(logLine(entry("silence", {}, 2) as never, "vi", "UTC").text).toContain("2 điểm lỗi");
  });
  it("a pause of the work clock reads as a pause, other breaks stay breaks", () => {
    const started = { ...entry("session_started"), messageKey: "monitor.log.session_started" };
    for (const [locale, table] of [
      ["en", en],
      ["vi", vi_],
    ] as const) {
      expect(logLine(started as never, locale, "UTC", 5, true).text).toBe(
        table["focus.log.session_started_no_camera"],
      );
      expect(logLine(started as never, locale, "UTC", 5).text).toBe(
        table["monitor.log.session_started"],
      );
    }
    const paused = logLine(entry("break_started", { breakKind: "schedule" }) as never, "en", "UTC");
    expect(paused.text).toBe("Paused. Paused time does not count towards the pomodoro.");
    const back = logLine(entry("break_ended", { breakKind: "schedule" }) as never, "en", "UTC");
    expect(back.text).toBe("Session resumed.");
    expect(
      logLine(entry("break_started", { breakKind: "manual" }) as never, "en", "UTC").text,
    ).toBe("A break started.");
  });
  it.each([
    ["full", true, true],
    ["full", false, false],
    ["no_camera", true, false],
    ["checklist_only", true, false],
    ["graduated", true, false],
  ])("level %s, monitored %s: the log claims a camera only if %s", (level, monitored, camera) => {
    expect(usesCamera(level, monitored)).toBe(camera);
    const settings = { timeZone: "UTC", supervision: level, workMinutes: 25, breakMinutes: 5 };
    for (const [locale, table] of [
      ["en", en],
      ["vi", vi_],
    ] as const) {
      const lines = sessionLog(
        [entry("session_started"), entry("finished_early")] as never[],
        locale,
        settings,
        monitored,
      );
      // Newest first, and only the start line depends on the camera.
      expect(lines.map((l) => l.text)).toEqual([
        table["monitor.log.finished_early"],
        table[camera ? "monitor.log.session_started" : "focus.log.session_started_no_camera"],
      ]);
    }
  });
  it("every log key the monitor writes has text in both languages", () => {
    const keys = readFileSync(
      new URL("../../../services/monitor/src/locales/en.json", import.meta.url),
      "utf8",
    );
    for (const k of Object.keys(JSON.parse(keys)).filter((k) => k.startsWith("monitor.log."))) {
      expect(en).toHaveProperty([k]);
      expect(vi_).toHaveProperty([k]);
    }
  });
});

const baseBlock: FocusBlock = {
  title: "Deep work block",
  range: "09:00 – 10:30",
  taskId: TASK,
  monitored: true,
  pomodoroIndex: 1,
  pomodoroCount: 3,
  ended: false,
};
const props = (over: Record<string, unknown> = {}) => ({
  locale: "en" as const,
  state: "idle" as const,
  startAllowed: true,
  block: baseBlock,
  reducedMonitoring: false,
  halt: null,
  clockText: "25:00",
  fraction: 1,
  workMinutes: 25,
  pomodoroPercent: 0,
  pomodoroText: "1 / 3",
  distractions: 0,
  faultPoints: 0,
  summaryFailed: false,
  log: [],
  urgent: null,
  leaveOpen: false,
  leaveReason: "",
  notice: null,
  connection: "stable" as const,
  presence: "unknown" as const,
  tabOpen: "unknown" as const,
  switches: { pip: true, sound: true, fullscreen: false },
  camera: null,
  onAction: () => {},
  onLeaveReason: () => {},
  onSendLeave: () => {},
  onCancelLeave: () => {},
  onReason: () => {},
  onSwitch: () => {},
  ...over,
});
const render = (over: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(FocusSessionView, props(over) as never));

describe("loadFocusTarget: which block and running session the screen follows", () => {
  const settings = { timeZone: "UTC", supervision: "full", workMinutes: 25, breakMinutes: 5 };
  const OTHER = "0190a0a0-0000-7000-8000-0000000000aa";
  const sessionView = (taskId: string) => ({
    id: SID,
    taskId,
    startedAt: new Date(NOW).toISOString(),
    durationMinutes: 25,
    endedAt: null,
    plannedEndAt: new Date(NOW + 25 * 60_000).toISOString(),
    remainingSeconds: 25 * 60,
    phase: "work",
    monitoringPaused: false,
    break: null,
    pause: null,
    pomodoroIndex: 1,
    pomodoroCount: 1,
    stopReason: null,
    serverNow: new Date(NOW).toISOString(),
  });
  /** A whole task of the contract; its day is before today, as past midnight. */
  const fullTask = (task: object) => ({
    day: "2026-11-27",
    window: null,
    estimatedMinutes: 75,
    energyLevel: null,
    definitionOfDone: null,
    monitoringProfile: "camera",
    kind: "desk",
    carriedCount: 0,
    parentRecurrenceId: null,
    ...task,
  });
  /** A day with `blocks`, one checklist task per entry of `tasks` and a session on `running`. */
  const server = (blocks: unknown[], tasks: object[], running: string | null) =>
    vi.fn(async (url: string) => {
      const u = new URL(url, "http://web");
      if (u.pathname.startsWith("/api/timetable-rows/day/")) return json(200, dayBody(blocks));
      if (u.pathname === "/api/checklist") return json(200, { ok: true, data: { tasks } });
      if (u.pathname.startsWith("/api/tasks/")) {
        const id = u.pathname.slice("/api/tasks/".length);
        const task = (tasks as { id: string }[]).find((t) => t.id === id);
        return task
          ? json(200, { ok: true, data: { task: fullTask(task) } })
          : json(404, { ok: false, error: { code: "schedule.task_not_in_plan", message: "x" } });
      }
      if (u.pathname === "/api/settings") {
        return json(200, { ok: true, data: { values: { "calendar.time_zone": "UTC" } } });
      }
      const asked = u.pathname === "/api/sessions/active" ? u.searchParams.get("taskId") : running;
      return running && asked === running
        ? json(200, { ok: true, data: { session: sessionView(running) } })
        : json(200, { ok: true, data: { session: null } });
    });
  const own = { id: OTHER, title: "Read the report", state: "in_progress" };
  const load = (f: ReturnType<typeof server>, sessionId = "", taskId: string | null = null) =>
    loadFocusTarget({ sessionId, taskId }, new Date(NOW), settings, f);

  it("shows the running session of an unmonitored task that is no block of today", async () => {
    for (const blocks of [[], [block()]]) {
      const f = server(blocks, [{ ...own, monitoringProfile: "none" }], OTHER);
      expect(await load(f)).toMatchObject({
        status: "ready",
        session: { id: SID, taskId: OTHER },
        startAllowed: true,
        block: { taskId: OTHER, title: "Read the report", range: "", monitored: false },
      });
    }
  });
  it("shows the same for a session or a task named by the link", async () => {
    const f = () => server([block()], [{ ...own, monitoringProfile: "none" }], OTHER);
    for (const got of [await load(f(), SID), await load(f(), "", OTHER)]) {
      expect(got).toMatchObject({ block: { taskId: OTHER }, session: { id: SID } });
    }
  });
  it("shows an unmonitored block of today while its session runs", async () => {
    const free = block({ name: "Free", monitored: false }, { id: OTHER, state: "in_progress" });
    const f = server([block(), free], [own], OTHER);
    expect(await load(f)).toMatchObject({ block: { title: "Free", monitored: false } });
  });
  it("keeps the block of the hour when nothing runs, and is empty without one", async () => {
    expect(await load(server([block()], [], null))).toMatchObject({
      status: "ready",
      session: null,
      block: { taskId: TASK, monitored: true },
    });
    expect(await load(server([], [], null))).toEqual({ status: "empty" });
  });
  it.each([
    ["camera", true],
    ["checklist_only", false],
    ["offline_checkin", false],
    ["none", false],
  ])("monitors a task outside the timetable with profile %s: %s", async (profile, monitored) => {
    const f = server([], [{ ...own, monitoringProfile: profile }], OTHER);
    expect(await load(f)).toMatchObject({ status: "ready", block: { monitored } });
  });
  it("never shows another block over a session whose task cannot be matched", async () => {
    const absent = () => server([block()], [], OTHER);
    const unreadable = () => {
      const ok = absent();
      return vi.fn(async (url: string) =>
        url.startsWith("/api/tasks/") ? json(500, {}) : ok(url),
      );
    };
    for (const f of [absent, unreadable]) {
      expect(await load(f(), SID)).toEqual({ status: "error" });
      expect(await load(f(), "", OTHER)).toEqual({ status: "error" });
    }
  });
  describe("a session whose task is on neither of today's lists (past midnight)", () => {
    const task = { ...own, window: { start: "23:30", end: "00:30" } };
    /** Neither the timetable nor the checklist of today holds the task. */
    const pastMidnight = () => {
      const known = server([block()], [task], OTHER);
      return vi.fn(async (url: string) =>
        url.startsWith("/api/checklist")
          ? json(200, { ok: true, data: { tasks: [] } })
          : known(url),
      );
    };
    const links: [string, string, string | null][] = [
      ["session id", SID, null],
      ["task id", "", OTHER],
    ];

    it.each(links)("is opened by %s with its own title and times", async (_, sid, taskId) => {
      const f = pastMidnight();
      const got = await load(f, sid, taskId);
      expect(got).toMatchObject({
        status: "ready",
        startAllowed: true,
        session: { id: SID, taskId: OTHER },
        block: {
          title: "Read the report",
          range: "23:30 – 00:30",
          taskId: OTHER,
          monitored: true,
          ended: false,
        },
      });
      expect(f.mock.calls.map(([url]) => url)).toContain(`/api/tasks/${OTHER}`);
    });

    it.each(links)("opened by %s can be paused, resumed and finished", async (_, sid, taskId) => {
      const got = await load(pastMidnight(), sid, taskId);
      if (got.status !== "ready" || !got.session) throw new Error("no session");
      const draw = (session: FocusSession) =>
        render({
          state: focusState({ session, away: false }),
          halt: clockHalt(session),
          block: got.block,
        });
      const has = (html: string, action: "pause" | "resume" | "finish") =>
        html.includes(`>${en[`focus.action.${action}`]}</button>`);
      const focusing = draw(got.session);
      expect(has(focusing, "pause")).toBe(true);
      expect(has(focusing, "finish")).toBe(true);
      const paused = draw({ ...got.session, pause: { endsAtMs: NOW + 60_000 } });
      expect(paused).toContain(en["focus.state.paused"]);
      expect(paused).toContain("focus-time-paused");
      expect(has(paused, "resume")).toBe(true);
      const finished = draw({ ...got.session, phase: "done" });
      expect(finished).toContain(en["focus.state.ended"]);
      expect(has(finished, "pause")).toBe(false);
    });

    it("has no time range for a task without a window", async () => {
      const got = await load(server([], [own], OTHER), SID);
      expect(got).toMatchObject({ status: "ready", block: { range: "" } });
    });

    it("never turns the camera on for an unmonitored one", async () => {
      const got = await load(server([], [{ ...own, monitoringProfile: "none" }], OTHER), SID);
      if (got.status !== "ready") throw new Error("not ready");
      expect(usesCamera("full", got.block.monitored)).toBe(false);
    });
  });
  describe("a link naming a task that is no block of today, with no running session", () => {
    const named = (f: ReturnType<typeof server>) => load(f, "", OTHER);

    it("shows that task as ended once it is done, never another block", async () => {
      const done = { ...own, state: "done", window: { start: "23:30", end: "00:30" } };
      for (const blocks of [[], [block()]]) {
        const got = await named(server(blocks, [done], null));
        expect(got).toMatchObject({
          status: "ready",
          session: null,
          startAllowed: false,
          block: {
            taskId: OTHER,
            title: "Read the report",
            range: "23:30 – 00:30",
            pomodoroIndex: 1,
            pomodoroCount: 1,
            ended: true,
          },
        });
        const ready = got as Extract<FocusTarget, { status: "ready" }>;
        const state = focusState({ session: null, away: false, blockEnded: ready.block.ended });
        expect(state).toBe("ended");
      }
    });

    it("never takes the running session of the other block", async () => {
      const got = await named(server([block()], [{ ...own, state: "done" }], TASK));
      expect(got).toMatchObject({ session: null, block: { taskId: OTHER, ended: true } });
    });

    it("can be started while the task is still open", async () => {
      const got = await named(server([block()], [{ ...own, state: "planned" }], null));
      expect(got).toMatchObject({ startAllowed: true, block: { taskId: OTHER, ended: false } });
    });

    it("is an error when the task cannot be read", async () => {
      expect(await named(server([block()], [], null))).toEqual({ status: "error" });
      expect(await named(server([], [], null))).toEqual({ status: "error" });
    });
  });
  describe("a planned task with a window on an earlier day cannot be started (#1802)", () => {
    const window = { start: "09:00", end: "10:30" };
    const linked = (task: object, zone = "UTC", now = NOW, blocks: unknown[] = []) =>
      loadFocusTarget(
        { sessionId: "", taskId: OTHER },
        new Date(now),
        { ...settings, timeZone: zone },
        server(blocks, [{ ...own, ...task }], null),
      );
    const earlier = { state: "planned", day: "2026-11-27", window };

    it.each([
      ["planned", "2026-11-27", window, false],
      ["planned", "2026-11-27", null, true],
      ["planned", "2026-11-28", window, true],
      ["planned", "2026-11-29", window, true],
      ["in_progress", "2026-11-27", window, true],
      ["done", "2026-11-28", window, false],
      ["skipped", "2026-11-28", window, false],
      ["carried", "2026-11-27", window, false],
      ["cancelled", "2026-11-28", null, false],
    ])("%s task of %s with window %o: Start %s", async (state, day, win, open) => {
      expect(await linked({ state, day, window: win })).toMatchObject({
        status: "ready",
        session: null,
        startAllowed: open,
        block: { taskId: OTHER, title: "Read the report", ended: !open },
      });
    });

    it("takes today from the user's time zone, not from UTC", async () => {
      // 01:00 on the 28th in Ho Chi Minh City, still the 27th in UTC.
      const now = Date.parse("2026-11-27T18:00:00.000Z");
      expect(await linked(earlier, "Asia/Ho_Chi_Minh", now)).toMatchObject({
        startAllowed: false,
        block: { ended: true },
      });
      expect(await linked(earlier, "UTC", now)).toMatchObject({
        startAllowed: true,
        block: { ended: false },
      });
    });

    it("draws Ended with neither Start nor Start a new session", async () => {
      const got = await linked(earlier, "UTC", NOW, [block()]);
      if (got.status !== "ready") throw new Error("not ready");
      expect(got.block.range).toBe("09:00 – 10:30");
      const state = focusState({ session: null, away: false, blockEnded: got.block.ended });
      const html = render({ state, block: got.block, startAllowed: got.startAllowed });
      expect(html).toContain(en["focus.state.ended"]);
      expect(html).not.toContain(`>${en["focus.action.start"]}<`);
      expect(html).not.toContain(`>${en["focus.action.restart"]}<`);
    });

    it("offers no new session after an ended one", async () => {
      const f = server([], [{ ...own, ...earlier }], null);
      expect(await loadTaskOpen(OTHER, new Date(NOW), "UTC", f)).toBe(false);
      expect(await loadRestart(OTHER, new Date(NOW), settings, f)).toEqual({ status: "closed" });
    });

    it("keeps the actions of an active session on such a task", async () => {
      const f = server([], [{ ...own, ...earlier }], OTHER);
      expect(await load(f, "", OTHER)).toMatchObject({
        startAllowed: false,
        session: { id: SID, taskId: OTHER },
      });
      const got = await load(f, "", OTHER);
      if (got.status !== "ready" || !got.session) throw new Error("no session");
      const state = focusState({ session: got.session, away: false, blockEnded: got.block.ended });
      expect(state).toBe("focusing");
    });
  });
  it("is an error for a session that cannot be read", async () => {
    expect(await load(server([block()], [], null), SID)).toEqual({ status: "error" });
  });

  describe("opened without a link just after local midnight (#1779)", () => {
    const BLOCK_SID = "0190a0a0-0000-7000-8000-0000000000bb";
    const late = {
      ...own,
      day: "2026-11-27",
      window: { start: "23:30", end: "00:30" },
    };
    interface World {
      zone: string;
      now: number;
      /** Checklist per date; a date not named is an empty list, null cannot be read. */
      lists: Record<string, object[] | null>;
      blocks?: unknown[];
      /** Open session per task id. */
      sessions?: Record<string, Record<string, unknown>>;
    }
    const open = (taskId: string, now: number, over: object = {}) => ({
      ...sessionView(taskId),
      startedAt: new Date(now - 20 * 60_000).toISOString(),
      plannedEndAt: new Date(now + 5 * 60_000).toISOString(),
      remainingSeconds: 5 * 60,
      serverNow: new Date(now).toISOString(),
      ...over,
    });
    const world = ({ zone, lists, blocks = [], sessions = {} }: World) =>
      vi.fn(async (url: string) => {
        const u = new URL(url, "http://web");
        if (u.pathname.startsWith("/api/timetable-rows/day/")) return json(200, dayBody(blocks));
        if (u.pathname === "/api/checklist") {
          const date = u.searchParams.get("date") ?? "";
          const tasks = date in lists ? lists[date] : [];
          return tasks ? json(200, { ok: true, data: { tasks } }) : json(500, {});
        }
        if (u.pathname.startsWith("/api/tasks/")) {
          const id = u.pathname.slice("/api/tasks/".length);
          const task = Object.values(lists)
            .flatMap((list) => (list ?? []) as { id: string }[])
            .find((t) => t.id === id);
          return task
            ? json(200, { ok: true, data: { task: fullTask(task) } })
            : json(404, { ok: false, error: { code: "schedule.task_not_in_plan", message: "x" } });
        }
        if (u.pathname === "/api/settings") {
          return json(200, { ok: true, data: { values: { "calendar.time_zone": zone } } });
        }
        const session =
          u.pathname === "/api/sessions/active"
            ? sessions[u.searchParams.get("taskId") ?? ""]
            : Object.values(sessions).find((s) => u.pathname === `/api/sessions/${String(s.id)}`);
        return json(200, { ok: true, data: { session: session ?? null } });
      });
    const openScreen = (w: World, f = world(w)) =>
      loadFocusTarget(
        { sessionId: "", taskId: null },
        new Date(w.now),
        { ...settings, timeZone: w.zone },
        f,
      );
    const yesterdays = (zone: string, iso: string, over: object = {}): World => {
      const now = Date.parse(iso);
      return {
        zone,
        now,
        lists: { "2026-11-27": [late] },
        sessions: { [OTHER]: open(OTHER, now, over) },
      };
    };
    const shown = {
      status: "ready",
      session: { id: SID, taskId: OTHER, remainingSeconds: 5 * 60 },
      block: { taskId: OTHER, title: "Read the report", range: "23:30 – 00:30", ended: false },
    };

    it.each([
      ["UTC", "2026-11-28T00:10:00.000Z"],
      ["America/New_York", "2026-11-28T05:10:00.000Z"],
      ["Europe/Berlin", "2026-11-28T01:00:00.000Z"],
      ["Asia/Ho_Chi_Minh", "2026-11-27T17:10:00.000Z"],
    ])("shows yesterday's running session in %s", async (zone, iso) => {
      expect(await openScreen(yesterdays(zone, iso))).toMatchObject(shown);
    });

    it("shows a paused one as paused", async () => {
      const w = yesterdays("UTC", "2026-11-28T00:10:00.000Z", {
        pause: {
          startedAt: "2026-11-28T00:09:00.000Z",
          endsAt: "2026-11-28T00:19:00.000Z",
        },
      });
      const got = await openScreen(w);
      expect(got).toMatchObject(shown);
      if (got.status !== "ready" || !got.session) throw new Error("no session");
      expect(focusState({ session: got.session, away: false })).toBe("paused");
    });

    it("is shown instead of a current block that has no session", async () => {
      const w = yesterdays("UTC", "2026-11-28T00:10:00.000Z");
      expect(await openScreen({ ...w, blocks: [block()] })).toMatchObject(shown);
    });

    it("gives way to the running session of the current block", async () => {
      const w = yesterdays("UTC", "2026-11-28T00:10:00.000Z");
      const sessions = { ...w.sessions, [TASK]: open(TASK, w.now, { id: BLOCK_SID }) };
      expect(await openScreen({ ...w, blocks: [block()], sessions })).toMatchObject({
        session: { id: BLOCK_SID, taskId: TASK },
        block: { taskId: TASK },
      });
    });

    it("changes nothing when yesterday's task has no open session", async () => {
      const w = { ...yesterdays("UTC", "2026-11-28T00:10:00.000Z"), sessions: {} };
      expect(await openScreen({ ...w, blocks: [block()] })).toMatchObject({
        status: "ready",
        session: null,
        block: { taskId: TASK },
      });
      expect(await openScreen(w)).toEqual({ status: "empty" });
    });

    it("is an error when yesterday's list cannot be read", async () => {
      const w = yesterdays("UTC", "2026-11-28T00:10:00.000Z");
      const lists = { "2026-11-27": null };
      for (const blocks of [[], [block()]]) {
        expect(await openScreen({ ...w, blocks, lists })).toEqual({ status: "error" });
      }
    });

    it("asks for the calendar day before, also after a 23-hour day", async () => {
      const w: World = {
        zone: "America/New_York",
        now: Date.parse("2026-03-09T04:10:00.000Z"),
        lists: {},
      };
      const f = world(w);
      await openScreen(w, f);
      expect(
        f.mock.calls.map(([url]) => url).filter((u) => u.startsWith("/api/checklist")),
      ).toEqual(["/api/checklist?date=2026-03-09", "/api/checklist?date=2026-03-08"]);
    });
  });
});

describe("Pomodoro bar of a session", () => {
  /** 25 minutes of work started at NOW, as `GET /sessions/:id` answers `later` minutes on. */
  const read = async (over: Record<string, unknown>, later = 600) => {
    const view = {
      id: SID,
      taskId: TASK,
      startedAt: new Date(NOW).toISOString(),
      durationMinutes: 25,
      endedAt: null,
      plannedEndAt: new Date(NOW + 25 * 60_000).toISOString(),
      serverNow: new Date(NOW + later * 60_000).toISOString(),
      remainingSeconds: 0,
      phase: "done",
      monitoringPaused: false,
      break: null,
      pause: null,
      pomodoroIndex: 1,
      pomodoroCount: 2,
      stopReason: null,
      ...over,
    };
    const session = await loadFocusSession(SID, { now: () => NOW }, async () =>
      json(200, { ok: true, data: { session: view } }),
    );
    return session!;
  };
  const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

  it("stays at the time worked when a session was ended early", async () => {
    const session = await read({ endedAt: at(3) });
    expect(sessionPercent(session, 0)).toBe(6);
    // A remaining time left over from the last tick does not move it either.
    expect(sessionPercent(session, 22 * 60)).toBe(6);
  });
  it("leaves pauses out of the time worked", async () => {
    // Five minutes of pause moved the planned end to 00:30.
    const session = await read({ endedAt: at(8), plannedEndAt: at(30) });
    expect(sessionPercent(session, 0)).toBe(6);
  });
  it("counts the whole pomodoro after a natural end", async () => {
    expect(sessionPercent(await read({ endedAt: at(25) }), 0)).toBe(50);
  });
  it("follows the clock while the session is open", async () => {
    const session = await read({ phase: "work", remainingSeconds: 20 * 60 }, 5);
    expect(sessionPercent(session, 20 * 60)).toBe(10);
    expect(sessionPercent(session, 10 * 60)).toBe(30);
  });
});

describe("numbers of the left card", () => {
  const picked = { pomodoroIndex: 2, pomodoroCount: 3 };
  const counted = { distractions: 4, faultPoints: 5 };
  const unknown = { pomodoroText: "–", distractions: null, faultPoints: null };

  it("shows none for an ended card whose session cannot be read", () => {
    expect(cardNumbers("ended", null, picked, null)).toEqual(unknown);
  });
  it("keeps the block's place and zeros before a start", () => {
    expect(cardNumbers("idle", null, picked, null)).toEqual({
      pomodoroText: "2 / 3",
      distractions: 0,
      faultPoints: 0,
    });
    expect(cardNumbers("idle", null, null, null).pomodoroText).toBe("1 / 1");
  });
  it("reads a session that was read, ended or not", () => {
    for (const state of ["focusing", "ended"] as const) {
      expect(cardNumbers(state, SESSION, picked, counted)).toEqual({
        pomodoroText: "1 / 3",
        ...counted,
      });
    }
  });
  it("draws the dash in the row and both tiles, with no new alert", () => {
    const html = render({ state: "ended", startAllowed: false, ...unknown });
    expect(html).toContain("<strong>–</strong>");
    expect(html.match(/<span class="focus-tile-value">–<\/span>/g)).toHaveLength(2);
    expect(html).not.toContain(en["focus.summary_unavailable"]);
  });
});

describe("FocusSessionView", () => {
  it("says an unmonitored task has no camera and never claims it is monitored", () => {
    const block = { ...baseBlock, range: "", monitored: false };
    const html = render({ state: "focusing", block });
    expect(html).toContain(en["focus.block.unmonitored"]);
    expect(html).not.toContain(en["focus.block.monitored"]);
    expect(html).not.toContain(en["focus.block.reduced"]);
    expect(html).not.toContain(en["focus.camera.note.idle"]);
    // No time range and no monitoring: the line is left out, so it takes no gap.
    expect(html).not.toContain('<span class="focus-label focus-label-plain"></span>');
  });
  it("draws the three regions in artboard order with its own header", () => {
    const html = render();
    const at = (s: string) => html.indexOf(s);
    expect(html).toContain('href="/schedule"');
    expect(html).toContain(en["focus.title"]);
    expect(at(en["focus.block.label"])).toBeLessThan(at('role="timer"'));
    expect(at('role="timer"')).toBeLessThan(at(en["focus.camera.title"]));
    expect(html).toContain("Deep work block");
    expect(html).toContain("09:00 – 10:30");
    expect(html).toContain(en["focus.block.monitored"]);
    expect(html).toContain("1 / 3");
    expect(html).toContain("25:00");
    expect(html).toContain("Each pomodoro is 25 minutes");
    expect(html).toContain(en["focus.log.empty"]);
    expect(html).toContain('href="/budget?tab=penalties"');
    expect(html).toContain(en["focus.privacy"]);
  });
  it("reads Ended with no Start and an ended log note for a block whose session is over", () => {
    const html = render({ state: "ended", startAllowed: false });
    expect(html).toContain(en["focus.state.ended"]);
    expect(html).toContain(en["focus.log.empty_ended"]);
    expect(html).not.toContain(en["focus.log.empty"]);
    expect(html).not.toContain(`>${en["focus.action.start"]}<`);
  });
  it("renders the idle state with Start, the three switches and no prototype buttons", () => {
    const html = render();
    expect(html).toContain(`>${en["focus.action.start"]}<`);
    expect(html).toContain(en["focus.state.idle"]);
    expect(html.match(/role="switch"/g)).toHaveLength(3);
    expect(html).not.toMatch(/Prototype|Bản mẫu/);
    expect(html).toContain(en["focus.signal.not_measured"]);
    expect(html).toContain(en["focus.signal.stable"]);
    expect(html).toContain(en["focus.signal.noted_only"]);
  });
  it("hides Start when the block cannot be started", () => {
    expect(render({ startAllowed: false })).not.toContain(`>${en["focus.action.start"]}<`);
  });
  it("renders every state in both languages", () => {
    for (const state of ["idle", "focusing", "paused", "break", "ended", "away"]) {
      for (const [locale, cat] of [
        ["en", en],
        ["vi", vi_],
      ] as const) {
        const html = render({ state, locale });
        const text = cat[`focus.state.${state}` as keyof typeof en];
        expect(html).toContain(text.replaceAll("'", "&#x27;"));
      }
    }
  });
  it("shows the leave form with Send disabled while the reason is empty", () => {
    const html = render({ state: "focusing", leaveOpen: true });
    expect(html).toContain(en["focus.leave.label"]);
    // The canvas button is drawn like any other and does nothing while the field is empty.
    expect(html).toMatch(
      /<button[^>]*aria-disabled="true"[^>]*>[^<]*Send reason and stop the session/,
    );
    expect(html).not.toMatch(/<button[^>]*[ ]disabled[^>]*>[^<]*Send reason and stop the session/);
    const filled = render({ state: "focusing", leaveOpen: true, leaveReason: "meeting" });
    expect(filled).not.toMatch(/aria-disabled[^>]*>[^<]*Send reason and stop the session/);
  });
  it("urgent prompt: heading by signal, countdown, four reason chips, no text field", () => {
    const html = render({
      state: "away",
      urgent: { ticketId: "t", signal: "no_face", secondsLeft: 45 },
    });
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain(en["focus.urgent.heading.no_face"]);
    expect(html).toContain("45");
    for (const k of ["restroom", "interruption", "water", "other"]) {
      expect(html).toContain(en[`focus.reason.${k}` as keyof typeof en]);
    }
    expect(html).not.toContain(en["focus.reason.urgent_task"]);
    expect(html).not.toContain("<textarea");
    expect(render({ state: "focusing" })).not.toContain("alertdialog");
  });
  it("the session log scrolls in its own area, newest first", () => {
    const html = render({
      state: "focusing",
      log: [
        { time: "09:10:00", text: "second", tone: "info" },
        { time: "09:00:00", text: "first", tone: "good" },
      ],
    });
    expect(html).toContain('class="mw-scroll');
    expect(html.indexOf("second")).toBeLessThan(html.indexOf("first"));
    expect(html).not.toContain(en["focus.log.empty"]);
  });
  it("the camera card reads presence: a face in view with a tab_away ticket says so", () => {
    const html = render({
      state: "away",
      cameraLive: true,
      presence: "yes",
      urgent: { ticketId: "t", signal: "tab_away", secondsLeft: 30 },
    });
    expect(html).toContain(en["focus.camera.sees"]);
    expect(html).not.toContain(en["focus.camera.none"]);
    const gone = render({ state: "focusing", cameraLive: true, presence: "no" });
    expect(gone).toContain(en["focus.camera.none"]);
  });
  it("error and empty draw the centre card only; empty links back to the schedule", () => {
    const error = render({ status: "error", block: null });
    expect(error).toContain('role="alert"');
    expect(error).not.toContain("mw-skeleton");
    expect(error).not.toContain(en["focus.camera.title"]);
    const empty = render({ status: "empty", block: null });
    expect(empty).toContain(en["focus.empty"]);
    expect(empty.match(/href="\/schedule"/g)).toHaveLength(2);
    expect(render({ status: "loading", block: null })).toContain("mw-skeleton");
  });
  it("the leave buttons share one row", () => {
    const html = render({ state: "focusing", leaveOpen: true });
    expect(html.match(/class="focus-leave-actions"/g)).toHaveLength(1);
  });
  it("a failed summary shows the error line, never a number", () => {
    const html = render({ summaryFailed: true });
    expect(html).toContain(en["focus.summary_unavailable"]);
  });
  it("reduced monitoring adds the note line and the camera reads as not on", () => {
    const html = render({ state: "focusing", reducedMonitoring: true });
    expect(html).toContain(en["focus.block.reduced"]);
    expect(html).toContain(en["focus.camera.off"]);
  });
  it("a refused action shows one alert line under the buttons", () => {
    expect(render({ notice: "focus.pause_refused" })).toContain(en["focus.pause_refused"]);
  });
  it("never renders a video or an image outside the camera slot", () => {
    expect(render()).not.toMatch(/<img|<canvas/);
  });
});

describe("camera frame (Q-0031, option A)", () => {
  it("never shows video: the icon and the caption stay while the camera runs", () => {
    for (const state of ["focusing", "paused", "away"] as const) {
      const html = render({ state, cameraLive: true, presence: state === "away" ? "no" : "yes" });
      expect(html).toContain('class="focus-frame-note"');
      expect(html).toContain('viewBox="0 0 24 24"');
    }
    expect(render({ state: "paused", cameraLive: true })).toContain(en["focus.camera.note.paused"]);
  });
  it("the on-device video element is not visible", () => {
    const css = readFileSync(new URL("../app/focus.css", import.meta.url), "utf8");
    const rule = css.match(/\.focus-video \{[^}]*\}/)?.[0] ?? "";
    expect(rule).toContain("opacity: 0");
    expect(rule).toContain("pointer-events: none");
    const src = readFileSync(new URL("../components/camera-monitor.tsx", import.meta.url), "utf8");
    expect(src).not.toContain('hidden={!embedded || state !== "running"}');
  });
});

describe("paused or resumed while the urgent prompt is open", () => {
  const urgent = { ticketId: "t", signal: "no_face", secondsLeft: 45 };
  const button = (html: string, label: string) => html.includes(`>${label}</button>`);
  const view = (session: FocusSession) =>
    render({ state: focusState({ session, away: true }), halt: clockHalt(session), urgent });
  const paused = { ...SESSION, pause: { endsAtMs: NOW + 60_000 } };

  it("names why the work clock stands still", () => {
    expect(clockHalt(null)).toBeNull();
    expect(clockHalt(SESSION)).toBeNull();
    expect(clockHalt(paused)).toBe("paused");
    expect(clockHalt({ ...SESSION, phase: "break" })).toBe("break");
    expect(clockHalt({ ...paused, phase: "done" })).toBeNull();
  });

  it("offers Resume instead of Pause and keeps the prompt answerable", () => {
    const html = view(paused);
    expect(button(html, en["focus.action.resume"])).toBe(true);
    expect(button(html, en["focus.action.leave"])).toBe(true);
    expect(button(html, en["focus.action.pause"])).toBe(false);
    expect(button(html, en["focus.action.finish"])).toBe(false);
    expect(html).toContain('role="alertdialog"');
    for (const k of ["restroom", "interruption", "water", "other"]) {
      expect(button(html, en[`focus.reason.${k}` as keyof typeof en])).toBe(true);
    }
    // The chip still names the open signal, and the clock pulses as for any pause.
    expect(html).toContain(en["focus.away.no_face"].replaceAll("'", "&#x27;"));
    expect(html).toContain("focus-time-paused");
  });

  it("offers Resume on a break between pomodoros too, without the pause pulse", () => {
    const html = view({ ...SESSION, phase: "break" });
    expect(button(html, en["focus.action.resume"])).toBe(true);
    expect(button(html, en["focus.action.pause"])).toBe(false);
    expect(html).not.toContain("focus-time-paused");
  });

  it("offers Pause again once the session is resumed", () => {
    const html = view({ ...paused, pause: null });
    expect(button(html, en["focus.action.pause"])).toBe(true);
    expect(button(html, en["focus.action.finish"])).toBe(true);
    expect(button(html, en["focus.action.resume"])).toBe(false);
    expect(html).not.toContain("focus-time-paused");
    expect(html).toContain('role="alertdialog"');
  });
});

describe("camera card of a halted session with the urgent prompt open", () => {
  const rows = (halt: "paused" | "break" | null, signal: "no_face" | "tab_away" | null) =>
    signalRows({
      running: true,
      held: halt !== null,
      halt,
      signal,
      cameraRunning: true,
      modelReady: true,
      presence: "present",
      tabVisible: true,
    });
  const cam = (halt: "paused" | "break", signal: "no_face" | "tab_away" | "camera_off" | null) =>
    cameraView({ state: "away", halt, signal, reduced: false, live: false, presence: "unknown" });

  it("says no person for a missing face", () => {
    for (const halt of ["paused", "break"] as const) {
      expect(cam(halt, "no_face")).toEqual({
        chip: "focus.camera.none",
        note: "focus.camera.note.none",
        tone: "danger",
      });
      expect(rows(halt, "no_face")).toEqual({ presence: "no", tabOpen: "unknown" });
    }
  });

  it("says the camera is paused for any other signal", () => {
    for (const signal of ["tab_away", "camera_off", null] as const) {
      expect(cam("paused", signal)).toEqual({
        chip: "focus.camera.paused",
        note: "focus.camera.note.paused",
        tone: "neutral",
      });
    }
    expect(rows("paused", "tab_away")).toEqual({ presence: "unknown", tabOpen: "unknown" });
  });

  it("keeps the unmonitored and reduced notes first", () => {
    const base = { state: "away", halt: "paused", signal: "no_face" } as const;
    const off = { live: false, presence: "unknown" } as const;
    expect(cameraView({ ...base, ...off, reduced: true }).note).toBe("focus.block.reduced");
    expect(cameraView({ ...base, ...off, reduced: false, unmonitored: true }).note).toBe(
      "focus.block.unmonitored",
    );
  });

  it("draws both cases on the screen", () => {
    const html = (signal: string) =>
      render({
        state: "away",
        halt: "paused",
        presence: signal === "no_face" ? "no" : "unknown",
        urgent: { ticketId: "t", signal, secondsLeft: 30 },
      });
    expect(html("no_face")).toContain(en["focus.camera.none"]);
    expect(html("no_face")).toContain(en["focus.camera.note.none"]);
    expect(html("tab_away")).toContain(en["focus.camera.note.paused"]);
    for (const signal of ["no_face", "tab_away"]) {
      expect(html(signal)).not.toContain(en["focus.camera.note.idle"]);
    }
  });
});

describe("frozenRemaining", () => {
  it("holds the value from the moment the urgent prompt opens until it closes", () => {
    expect(frozenRemaining(null, false, 600)).toBeNull();
    expect(frozenRemaining(null, true, 600)).toBe(600);
    expect(frozenRemaining(600, true, 590)).toBe(600);
    expect(frozenRemaining(600, false, 570)).toBeNull();
  });
});

describe("focus.css against the canvas", () => {
  const css = readFileSync(new URL("../app/focus.css", import.meta.url), "utf8");
  it("keeps the canvas column bases and the 56 px clock at every width", () => {
    expect(css).not.toMatch(/flex-basis:\s*378px/);
    expect(css).not.toMatch(/\.focus-time \{\s*font-size:\s*38px/);
  });
  it("fills the chip of a break or a pause with the gold of the canvas, light and dark", () => {
    const rule = css.match(/\.focus-state-warning \{[^}]*\}/)?.[0];
    expect(rule).toContain("light-dark(var(--mw-gold-bg), rgb(217 181 110 / 0.14))");
    expect(rule).toContain("light-dark(var(--mw-gold-ink), rgb(232 203 142))");
  });
  it("wraps the title at spaces only", () => {
    expect(css.match(/\.focus-title \{[^}]*\}/)?.[0]).toMatch(/overflow-wrap:\s*normal/);
  });
  it("the back link never wraps or shrinks", () => {
    expect(css.match(/\.focus-back \{[^}]*\}/)?.[0]).toMatch(/flex-shrink:\s*0/);
    expect(css.match(/\.focus-back \{[^}]*\}/)?.[0]).toMatch(/white-space:\s*nowrap/);
  });
});

describe("locale files", () => {
  it("both define every focus key and a heading and chip per signal", () => {
    const focusKeys = Object.keys(en).filter((k) => k.startsWith("focus."));
    for (const k of focusKeys) expect(vi_).toHaveProperty([k]);
    for (const signal of TicketSignalSchema.options) {
      for (const cat of [en, vi_]) {
        expect(cat).toHaveProperty([`focus.urgent.heading.${signal}`]);
        expect(cat).toHaveProperty([`focus.away.${signal}`]);
      }
    }
  });
});

describe("own header", () => {
  it("the focus screen replaces the top bar; other screens keep it", () => {
    expect(hasOwnHeader("/schedule/focus")).toBe(true);
    expect(hasOwnHeader("/monitor")).toBe(true);
    expect(hasOwnHeader("/schedule")).toBe(false);
    expect(hasOwnHeader("/schedule/focused")).toBe(false);
  });
});

describe("video never leaves the device", () => {
  it("the camera sender stays the frame-guarded JSON sender in the embedded screen", () => {
    const src = readFileSync(new URL("../components/camera-monitor.tsx", import.meta.url), "utf8");
    expect(src).toContain("createFrameGuardedFetch");
    expect(src).not.toMatch(/MediaRecorder|toDataURL|toBlob|captureStream|FormData/);
  });
});

describe("loadRestart: what Start a new session shows", () => {
  const settings = { timeZone: "UTC", supervision: "full", workMinutes: 25, breakMinutes: 5 };
  const taskBody = (state: string) => ({
    ok: true,
    data: {
      task: {
        id: TASK,
        title: "Deep work block",
        day: "2026-11-28",
        window: { start: "09:00", end: "10:30" },
        estimatedMinutes: 90,
        energyLevel: null,
        definitionOfDone: null,
        monitoringProfile: "camera",
        kind: "desk",
        state,
        carriedCount: 0,
        parentRecurrenceId: null,
      },
    },
  });
  const sessionBody = {
    ok: true,
    data: {
      session: {
        id: SID,
        taskId: TASK,
        startedAt: new Date(NOW).toISOString(),
        durationMinutes: 25,
        endedAt: null,
        plannedEndAt: new Date(NOW + 25 * 60_000).toISOString(),
        remainingSeconds: 25 * 60,
        phase: "work",
        monitoringPaused: false,
        break: null,
        pause: null,
        pomodoroIndex: 2,
        pomodoroCount: 3,
        stopReason: null,
        serverNow: new Date(NOW).toISOString(),
      },
    },
  };
  interface Answers {
    blocks?: unknown[];
    task?: string;
    running?: boolean;
    fails?: string;
  }
  const server = (answers: Answers) =>
    vi.fn(async (url: string, _init?: RequestInit) => {
      const { blocks = [block()], task = "in_progress", running = false, fails } = answers;
      if (fails && url.startsWith(fails)) return json(500, {});
      if (url.startsWith("/api/timetable-rows/day/")) return json(200, dayBody(blocks));
      if (url.startsWith("/api/tasks/")) return json(200, taskBody(task));
      if (url.startsWith("/api/sessions/active")) {
        return json(200, running ? sessionBody : { ok: true, data: { session: null } });
      }
      return running ? json(200, sessionBody) : json(404, {});
    });
  const restart = async (answers: Answers) => {
    const f = server(answers);
    const result = await loadRestart(TASK, new Date(NOW), settings, f);
    // Asking for a new session never starts one.
    expect(f.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
    expect(f.mock.calls.map(([url]) => url)).not.toContain("/api/sessions/start");
    return result;
  };

  it("shows the session of the task that is already active", async () => {
    expect(await restart({ running: true })).toMatchObject({
      status: "ready",
      session: { id: SID, taskId: TASK },
      block: { taskId: TASK },
    });
  });

  it("is Not started with Start while no session is active and the task is open", async () => {
    const got = await restart({});
    expect(got).toMatchObject({
      status: "ready",
      session: null,
      startAllowed: true,
      block: { taskId: TASK, range: "09:00 – 10:30", ended: false },
    });
    expect(focusState({ session: null, away: false, blockEnded: false })).toBe("idle");
    expect(stateView("idle", true).actions).toEqual(["start"]);
  });

  it("allows Start for a carried task whose window has passed", async () => {
    const blocks = [block({}, { state: "missed" })];
    expect(await restart({ blocks, task: "planned" })).toMatchObject({
      status: "ready",
      session: null,
      startAllowed: true,
      block: { taskId: TASK, ended: false },
    });
  });

  it("reads the pomodoro place again, so it names the next pomodoro", async () => {
    const got = await restart({ blocks: [block({}, { pomodoroIndex: 2 })] });
    expect(got).toMatchObject({ block: { pomodoroIndex: 2, pomodoroCount: 3 } });
  });

  it("works for a task that is no block of today", async () => {
    expect(await restart({ blocks: [] })).toMatchObject({
      status: "ready",
      session: null,
      startAllowed: true,
      block: { taskId: TASK, title: "Deep work block", ended: false },
    });
  });

  it.each(["done", "cancelled", "carried", "skipped"])(
    "is closed when the task is %s",
    async (task) => {
      for (const blocks of [[block()], []]) {
        expect(await restart({ blocks, task })).toEqual({ status: "closed" });
      }
    },
  );

  it("is closed when the task of a block of today cannot be read", async () => {
    expect(await restart({ fails: "/api/tasks/" })).toEqual({ status: "closed" });
  });

  it.each(["/api/timetable-rows/day/", "/api/sessions/active"])(
    "is an error when %s fails",
    async (fails) => {
      expect(await restart({ fails })).toEqual({ status: "error" });
    },
  );

  it("is an error when a task that is no block of today cannot be read", async () => {
    expect(await restart({ blocks: [], fails: "/api/tasks/" })).toEqual({ status: "error" });
  });

  describe("the same screen opened by a task link on a missed block (#1794)", () => {
    const missed = [block({}, { state: "missed", pomodoroIndex: 2 })];
    const open = async (answers: Answers) => {
      const f = server({ blocks: missed, ...answers });
      const result = await loadFocusTarget(
        { sessionId: "", taskId: TASK },
        new Date(NOW),
        settings,
        f,
      );
      expect(f.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
      return result;
    };

    it("offers Start while the task is planned, as after asking for a new session", async () => {
      const got = await open({ task: "planned" });
      expect(got).toMatchObject({
        status: "ready",
        session: null,
        startAllowed: true,
        block: {
          taskId: TASK,
          range: "09:00 – 10:30",
          pomodoroIndex: 2,
          pomodoroCount: 3,
          ended: false,
        },
      });
      expect(got).toEqual(await restart({ blocks: missed, task: "planned" }));
    });

    it.each(["skipped", "cancelled", "carried"])(
      "stays ended with no action when the task is %s",
      async (task) => {
        expect(await open({ task })).toMatchObject({
          session: null,
          startAllowed: false,
          block: { ended: true },
        });
      },
    );

    it("stays ended with no action when the task cannot be read", async () => {
      expect(await open({ fails: "/api/tasks/" })).toMatchObject({
        status: "ready",
        session: null,
        startAllowed: false,
        block: { ended: true },
      });
    });

    it("shows the active session first", async () => {
      expect(await open({ task: "planned", running: true })).toMatchObject({
        session: { id: SID, taskId: TASK },
      });
    });

    it.each(["done", "finished_early"])("keeps a %s block ended", async (state) => {
      expect(await open({ blocks: [block({}, { state })], task: "done" })).toMatchObject({
        session: null,
        startAllowed: false,
        block: { ended: true },
      });
    });
  });
});
