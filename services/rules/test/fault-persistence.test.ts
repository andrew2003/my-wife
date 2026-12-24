import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createDb } from "@my-wife/service-kit";
import { createApp } from "../src/app";
import { openFaultStore } from "../src/drizzle-faults";
import { DEFAULT_FAULT_SETTINGS, type FaultSettings } from "../src/fault";
import {
  config,
  detected,
  given,
  HOUR,
  iso,
  MIN,
  ownUsersOnly,
  sentFor,
  T0,
} from "./fault-fixtures";

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("fault ledger (PostgreSQL)", () => {
  const run = `ledger-${Date.now().toString(36)}`;
  const closers: (() => Promise<unknown>)[] = [];
  let admin: ReturnType<typeof createDb>;

  beforeAll(async () => {
    await (await openFaultStore(url!)).close();
    admin = createDb(url!);
  });
  afterAll(async () => {
    for (const close of closers.splice(0)) await close();
    await admin.close();
  });

  /** A new process: nothing but the database survives. */
  async function boot(opts: { settings?: Partial<FaultSettings>; publishFails?: boolean } = {}) {
    const opened = await openFaultStore(url!);
    const events: EventEnvelope[] = [];
    const app = createApp(config, {
      faultStore: ownUsersOnly(opened.store, run),
      readFaultSettings: async () => ({ ...DEFAULT_FAULT_SETTINGS, ...opts.settings }),
      publish: (e) => {
        if (opts.publishFails) throw new Error("bus down");
        events.push(e);
      },
      now: () => new Date(T0.getTime() + 2 * MIN),
    });
    const stop = async () => {
      await app.close();
      await opened.close();
    };
    const post = async (path: string, payload: object) =>
      (await app.inject({ method: "POST", url: path, payload })).json().data;
    const faults = async (userId: string, query = "") =>
      (
        await app.inject({
          method: "GET",
          url: `/faults${query}`,
          headers: { "x-user-id": userId },
        })
      ).json().data;
    return { app, store: opened.store, events, stop, post, faults };
  }

  it("still has a consumed fault and its audit record after a restart", async () => {
    const user = `restart-${run}`;
    const first = await boot();
    await first.post("/events/fault-detected", detected(user, "s1"));
    await first.stop();

    const second = await boot();
    expect((await second.faults(user)).faults).toMatchObject([
      { signalRef: "s1", status: "pending_reason" },
    ]);
    expect(await second.post("/events/fault-detected", detected(user, "s1"))).toMatchObject({
      duplicate: true,
    });
    expect((await second.faults(user)).faults).toHaveLength(1);
    expect((await second.store.audit(user)).map((a) => a.action)).toEqual(["fault.opened"]);
    expect(second.events).toEqual([]);
    await second.stop();
  });

  it("runs the fault job only over the users of this run", async () => {
    // The database is shared with other test files: their faults are not this job's to close.
    const stranger = `${run}-stranger`;
    const app = await boot();
    await app.post("/events/fault-detected", detected(stranger, "s1"));
    await app.app.runFaultJob!(new Date(T0.getTime() + 30 * 24 * HOUR));
    expect((await app.store.audit(stranger)).map((a) => a.action)).toEqual(["fault.opened"]);
    await app.stop();
  });

  it("publishes an owed event after a restart", async () => {
    const user = `owed-${run}`;
    const first = await boot({ publishFails: true });
    await first.post("/events/fault-detected", detected(user, "s1"));
    await first.stop();
    const second = await boot();
    await second.post("/events/fault-detected", detected(user, "s1"));
    expect(second.events.map((e) => e.type)).toEqual(["fault.opened"]);
    await second.stop();
  });

  it("keeps the settings in force at detection across a restart", async () => {
    const user = `snapshot-${run}`;
    const first = await boot({ settings: { honestPercent: 100 } });
    await first.post("/events/fault-detected", detected(user, "s1"));
    await first.stop();
    const second = await boot({ settings: { honestPercent: 0 } });
    await second.post("/events/reason-given", given(user, "s1"));
    expect((await second.faults(user)).faults[0]).toMatchObject({
      status: "recorded",
      points: DEFAULT_FAULT_SETTINGS.weights.camera_off,
    });
    await second.stop();
  });

  it("keeps a reason that arrived before its fault across a restart", async () => {
    const user = `early-${run}`;
    const first = await boot();
    await first.post("/events/reason-given", given(user, "s1"));
    await first.stop();
    const second = await boot();
    await second.post("/events/fault-detected", detected(user, "s1"));
    expect((await second.faults(user)).faults[0]).toMatchObject({
      status: "recorded",
      reasonRef: "ticket-s1",
      points: 2,
    });
    await second.stop();
  });

  it("counts the silence limit from the delivery across a restart", async () => {
    const user = `asked-${run}`;
    const first = await boot();
    // The ticket opened ten minutes after the fact it is about.
    await first.post("/events/fault-detected", {
      ...detected(user, "s1"),
      occurredAt: iso(10 * MIN),
    });
    // The question reached the user ten minutes after that.
    expect(
      await first.post("/events/urgent-sent", sentFor(detected(user, "s1", 20 * MIN))),
    ).toEqual({ applied: true });
    await first.stop();
    const second = await boot();
    const silent = DEFAULT_FAULT_SETTINGS.urgentSilentAfterSeconds * 1000;
    await second.app.runFaultJob!(new Date(T0.getTime() + 10 * MIN + silent));
    expect((await second.faults(user)).faults[0]).toMatchObject({ status: "pending_reason" });
    await second.app.runFaultJob!(new Date(T0.getTime() + 20 * MIN + silent - 1));
    expect((await second.faults(user)).faults[0]).toMatchObject({ status: "pending_reason" });
    await second.app.runFaultJob!(new Date(T0.getTime() + 20 * MIN + silent));
    expect((await second.faults(user)).faults[0]).toMatchObject({ status: "recorded" });
    await second.stop();
  });

  it("finalises a stored fault with the job after its deadline, once", async () => {
    const user = `job-${run}`;
    const first = await boot();
    await first.post("/events/fault-detected", detected(user, "s1"));
    expect(await first.post("/events/urgent-sent", sentFor(detected(user, "s1")))).toEqual({
      applied: true,
    });
    await first.stop();
    const second = await boot();
    const late = new Date(T0.getTime() + 30 * 24 * HOUR);
    await second.app.runFaultJob!(late);
    await second.app.runFaultJob!(late);
    expect((await second.faults(user)).faults[0]).toMatchObject({
      status: "final",
      points: DEFAULT_FAULT_SETTINGS.weights.camera_off,
    });
    expect((await second.store.audit(user)).filter((a) => a.action === "fault.final")).toHaveLength(
      1,
    );
    await second.stop();
  });

  it("applies a stored reason that never reached its fault before finalising it", async () => {
    const user = `held-${run}`;
    const first = await boot();
    await first.post("/events/fault-detected", detected(user, "s1"));
    await first.store.holdReason(user, {
      signalRef: "s1",
      ticketId: "ticket-s1",
      givenAt: given(user, "s1").occurredAt,
      sourceEventId: "given-s1",
    });
    await first.stop();
    const second = await boot();
    await second.app.runFaultJob!(new Date(T0.getTime() + 30 * 24 * HOUR));
    expect((await second.faults(user)).faults[0]).toMatchObject({
      status: "final",
      reasonRef: "ticket-s1",
      points: 2,
    });
    await second.stop();
  });

  it("pages newest first from the database", async () => {
    const user = `page-${run}`;
    const app = await boot();
    for (const [i, ref] of ["a", "b", "c"].entries()) {
      await app.post("/events/fault-detected", detected(user, ref, i * MIN));
    }
    const first = await app.faults(user, "?limit=2");
    expect(first.faults.map((f: { signalRef: string }) => f.signalRef)).toEqual(["c", "b"]);
    const rest = await app.faults(user, `?limit=2&cursor=${first.nextCursor}`);
    expect(rest.faults.map((f: { signalRef: string }) => f.signalRef)).toEqual(["a"]);
    expect(rest.nextCursor).toBeNull();
    await app.stop();
  });

  it("keeps a special-mode period across a restart and waives later faults", async () => {
    const user = `special-${run}`;
    const started = {
      id: `special-mode-started-${user}`,
      type: "special_mode.started",
      userId: user,
      occurredAt: T0.toISOString(),
      schemaVersion: 1,
      payload: {
        periodId: `period-${run}`,
        kind: "sick",
        from: iso(-HOUR),
        to: iso(HOUR),
        retroactive: false,
      },
    };
    const first = await boot();
    await first.post("/events/fault-detected", detected(user, "s1"));
    expect(await first.post("/events/special-mode", started)).toEqual({ waived: 1 });
    await first.stop();

    const second = await boot();
    expect(await second.post("/events/special-mode", started)).toEqual({ waived: 0 });
    await second.post("/events/fault-detected", detected(user, "s2", MIN));
    expect((await second.faults(user)).faults).toMatchObject([
      { signalRef: "s2", outcome: "waived_system", waiver: "special_mode" },
      { signalRef: "s1", outcome: "waived_system", waiver: "special_mode" },
    ]);
    expect(await second.store.listSpecialPeriods(user)).toHaveLength(1);
    expect(await second.store.listSpecialPeriods(`other-${run}`)).toEqual([]);
    await second.stop();
  });

  it("lets the service role see only one user and never rewrite the audit trail", async () => {
    const user = `rls-${run}`;
    const app = await boot();
    await app.post("/events/fault-detected", detected(user, "s1"));
    await app.stop();
    const asRole = (statement: ReturnType<typeof sql>) =>
      admin.db.transaction(async (tx) => {
        await tx.execute(sql.raw("SET LOCAL ROLE rules_app"));
        await tx.execute(sql`SELECT set_config('app.user_id', 'nobody', true)`);
        return tx.execute(statement);
      });
    expect((await asRole(sql`SELECT * FROM rules.fault WHERE user_id = ${user}`)).rows).toEqual([]);
    for (const statement of [
      sql`UPDATE rules.fault_audit SET fault_id = 'x'`,
      sql`DELETE FROM rules.fault_audit`,
      sql`DELETE FROM rules.fault`,
    ]) {
      await expect(asRole(statement)).rejects.toThrow();
    }
  });
});
