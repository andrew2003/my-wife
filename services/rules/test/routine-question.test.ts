/**
 * MW-707: a routine fault is silent only when there is proof the user was asked about it: the chat
 * adapter accepted the question. The silence limit counts from that instant.
 */
import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import {
  DEFAULT_FAULT_SETTINGS,
  InMemoryFaultStore,
  createFaultService,
  type FaultQuestion,
} from "../src/fault";
import { createProductionDeps } from "../src/production";
import { createFaultQuestionSender } from "../src/fault-question";
import { config } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const T0 = new Date("2026-11-26T03:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const SILENT = DEFAULT_FAULT_SETTINGS.urgentSilentAfterSeconds * S;

const late = (faultType = "routine_missed", routine = "meal", reportedMs = 10 * MIN) =>
  ({
    id: "22222222-2222-4222-8222-222222222222",
    type: "routine.late_detected",
    userId: USER,
    occurredAt: at(reportedMs).toISOString(),
    schemaVersion: 1,
    payload: { routine, faultType, occurredAt: T0.toISOString(), minutesLate: 10 },
  }) as EventEnvelope;

/** `reachable` decides whether the chat takes the question at a given time. */
function setup(reachable: (now: number) => boolean) {
  const store = new InMemoryFaultStore();
  const asked: FaultQuestion[] = [];
  let now = T0.getTime();
  const svc = createFaultService({
    store,
    askReason: async (_userId, question) => {
      asked.push(question);
      return reachable(now - T0.getTime()) ? new Date(now) : null;
    },
  });
  const runJob = (ms: number) => {
    now = at(ms).getTime();
    return svc.runJob(at(ms));
  };
  const only = () => store.list(USER)[0]!;
  const deadline = () => Date.parse(only().faultDeadline) - T0.getTime();
  return { svc, store, asked, runJob, only, deadline };
}

const actions = (store: InMemoryFaultStore) => store.audit(USER).map((a) => a.action);

describe("a routine fault needs proof of asking before it is silent", () => {
  it.each([
    ["wake_late", "wake"],
    ["bedtime_missed", "sleep"],
    ["routine_missed", "meal"],
  ])("%s never asked is not silent, and costs nothing at its deadline", async (type, routine) => {
    const { svc, runJob, only, deadline, store } = setup(() => false);
    await svc.onRoutineLate(late(type, routine), at(10 * MIN));
    expect(only().askedAt).toBeNull();
    await runJob(10 * MIN + SILENT);
    await runJob(2 * HOUR);
    expect(only()).toMatchObject({ status: "pending_reason", points: 0 });
    await runJob(deadline());
    expect(only()).toMatchObject({ status: "final", outcome: "kept", points: 0 });
    expect(actions(store)).not.toContain("fault.question_delivered");
  });

  it.each([
    ["wake_late", "wake"],
    ["bedtime_missed", "sleep"],
    ["routine_missed", "meal"],
  ])("%s is silent the limit after the question was delivered", async (type, routine) => {
    const { svc, runJob, only, asked, store } = setup(() => true);
    await svc.onRoutineLate(late(type, routine), at(10 * MIN));
    await runJob(11 * MIN);
    expect(only()).toMatchObject({ status: "pending_reason", askedAt: at(11 * MIN).toISOString() });
    expect(asked).toEqual([
      { id: only().id, type, occurredAt: only().occurredAt, faultDeadline: only().faultDeadline },
    ]);
    await runJob(11 * MIN + SILENT - 1);
    expect(only().status).toBe("pending_reason");
    await runJob(11 * MIN + SILENT);
    expect(only()).toMatchObject({
      status: "recorded",
      points: DEFAULT_FAULT_SETTINGS.weights[type as "wake_late"],
    });
    // Asked once, with one audit record.
    expect(asked).toHaveLength(1);
    expect(actions(store).filter((a) => a === "fault.question_delivered")).toHaveLength(1);
  });

  it("a question held by quiet hours is asked again and counts from its delivery", async () => {
    const { svc, runJob, only, asked } = setup((ms) => ms >= 4 * HOUR);
    await svc.onRoutineLate(late(), at(10 * MIN));
    await runJob(11 * MIN);
    await runJob(HOUR);
    expect(only()).toMatchObject({ status: "pending_reason", askedAt: null });
    await runJob(4 * HOUR);
    expect(only().askedAt).toBe(at(4 * HOUR).toISOString());
    await runJob(4 * HOUR + SILENT - 1);
    expect(only().status).toBe("pending_reason");
    await runJob(4 * HOUR + SILENT);
    expect(only().status).toBe("recorded");
    expect(asked).toHaveLength(3);
  });

  it.each([
    { name: "the whole limit remained", before: SILENT, points: true },
    { name: "less than the limit remained", before: SILENT - S, points: false },
  ])("delivered late, $name", async (c) => {
    let from = Infinity;
    const { svc, runJob, only, deadline } = setup((ms) => ms >= from);
    await svc.onRoutineLate(late(), at(10 * MIN));
    from = deadline() - c.before;
    await runJob(from);
    expect(only().askedAt).toBe(at(from).toISOString());
    await runJob(deadline());
    expect(only()).toMatchObject({
      status: "final",
      outcome: "kept",
      points: c.points ? DEFAULT_FAULT_SETTINGS.weights.routine_missed : 0,
    });
  });

  it("asks nothing once the deadline passed", async () => {
    const { svc, runJob, asked, deadline } = setup(() => true);
    await svc.onRoutineLate(late(), at(10 * MIN));
    await runJob(deadline());
    expect(asked).toEqual([]);
  });

  it("asks nothing about a fault answered before the question", async () => {
    const { svc, runJob, only, asked } = setup(() => true);
    await svc.onRoutineLate(late(), at(10 * MIN));
    const answer = { reasonRef: "r1", evidenceCount: 0 };
    expect((await svc.answer(USER, only().id, answer, at(10 * MIN + S))).ok).toBe(true);
    await runJob(11 * MIN);
    expect(asked).toEqual([]);
    expect(only()).toMatchObject({ status: "recorded", askedAt: null });
  });

  it("asks nothing about a waived fault", async () => {
    const { svc, runJob, only, asked } = setup(() => true);
    await svc.onSpecialModeStarted(
      {
        id: "33333333-3333-4333-8333-333333333333",
        type: "special_mode.started",
        userId: USER,
        occurredAt: T0.toISOString(),
        schemaVersion: 1,
        payload: { periodId: "p1", from: at(-HOUR).toISOString(), to: at(HOUR).toISOString() },
      } as EventEnvelope,
      T0,
    );
    await svc.onRoutineLate(late(), at(10 * MIN));
    await runJob(11 * MIN);
    expect(only()).toMatchObject({ status: "final", outcome: "waived_system" });
    expect(asked).toEqual([]);
  });

  it("never times the question before the fault happened", async () => {
    const { svc, runJob, only } = setup(() => true);
    await svc.onRoutineLate(late(), at(10 * MIN));
    await runJob(-MIN);
    expect(only().askedAt).toBe(T0.toISOString());
  });

  it("keeps a failing question from stopping the job", async () => {
    const store = new InMemoryFaultStore();
    const errors: unknown[] = [];
    const svc = createFaultService({
      store,
      askReason: async () => {
        throw new Error("notify down");
      },
      onAskError: (err) => errors.push(err),
    });
    await svc.onRoutineLate(late(), at(10 * MIN));
    await expect(svc.runJob(at(11 * MIN))).resolves.toEqual({ timedOut: 0, settled: 0 });
    expect(store.list(USER)[0]!.askedAt).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it("asks nothing about a monitor fault", async () => {
    const { svc, runJob, asked } = setup(() => true);
    await svc.onFaultDetected(
      {
        id: "d1",
        type: "fault.detected",
        userId: USER,
        occurredAt: T0.toISOString(),
        schemaVersion: 1,
        payload: {
          signalRef: "s1",
          type: "no_face",
          occurredAt: T0.toISOString(),
          reason: "none",
          reasonRef: null,
          reasonKind: null,
          overlapsOutage: false,
        },
      } as EventEnvelope,
      T0,
    );
    await runJob(MIN);
    expect(asked).toEqual([]);
  });

  it("the fault job of the app asks through the wired sender", async () => {
    const faultStore = new InMemoryFaultStore();
    const app = createApp(config, { faultStore, askReason: async () => at(11 * MIN) });
    const res = await app.inject({
      method: "POST",
      url: "/events/routine-late",
      payload: late() as object,
    });
    expect(res.statusCode).toBe(200);
    await app.runFaultJob!(at(11 * MIN));
    expect(faultStore.list(USER)[0]!.askedAt).toBe(at(11 * MIN).toISOString());
    await app.close();
  });
});

describe("the question sent to notify", () => {
  const question: FaultQuestion = {
    id: "f1",
    type: "wake_late",
    occurredAt: T0.toISOString(),
    faultDeadline: at(24 * HOUR).toISOString(),
  };
  const sender = (respond: () => Promise<Response>) => {
    const calls: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const ask = createFaultQuestionSender({
      notifyUrl: () => "http://notify",
      now: () => at(MIN),
      fetchFn: (async (url: string, init: RequestInit) => {
        calls.push({
          url,
          headers: init.headers as Record<string, string>,
          body: JSON.parse(String(init.body)),
        });
        return respond();
      }) as typeof fetch,
    });
    return { ask, calls };
  };

  it("is a timed message with a deterministic id", async () => {
    const { ask, calls } = sender(async () =>
      Response.json({ ok: true, data: { delivered: true } }),
    );
    expect(await ask(USER, question)).toEqual(at(MIN));
    expect(calls[0]).toMatchObject({
      url: "http://notify/internal/fault-questions",
      headers: { "x-user-id": USER },
      body: {
        message: {
          id: "fault-question-f1",
          class: "timed",
          isWakeUp: false,
          sourceService: "rules",
          message: { key: "rules.question.wake_late", params: { occurredAt: T0.toISOString() } },
        },
      },
    });
  });

  it.each([
    ["not delivered", async () => Response.json({ ok: true, data: { delivered: false } })],
    ["an error answer", async () => new Response("no", { status: 500 })],
    [
      "no connection",
      async (): Promise<Response> => {
        throw new Error("down");
      },
    ],
  ])("is no proof on %s", async (_name, respond) => {
    expect(await sender(respond).ask(USER, question)).toBeNull();
  });

  it("is wired in the deployed container", () => {
    const deps = createProductionDeps({
      config,
      env: { NOTIFY_URL: "http://notify:4008" },
      nats: {} as never,
      stores: {} as never,
    });
    expect(deps.askReason).toBeTypeOf("function");
  });
});
