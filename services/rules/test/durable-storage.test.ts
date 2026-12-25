import { readFile } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createDb } from "@my-wife/service-kit";
import { createApp, type RulesDeps } from "../src/app";
import { openRulesStores } from "../src/drizzle-stores";
import { config, detected, HOUR, MIN, ownUsersOnly, sentFor, T0 } from "./fault-fixtures";

const url = process.env.DATABASE_URL;

const DAY = 24 * HOUR;
const CYCLE = "22222222-2222-4222-8222-222222222222";
const CATEGORY = "55555555-5555-4555-8555-555555555555";
const WANT = "66666666-6666-4666-8666-666666666666";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("secret-bytes")]);

const event = (
  userId: string,
  type: string,
  payload: object,
  id = `${type}-1`,
  at: Date = T0,
): EventEnvelope =>
  ({
    id,
    type,
    userId,
    occurredAt: at.toISOString(),
    schemaVersion: 1,
    payload,
  }) as EventEnvelope;

const overspend = (userId: string, excessVnd = 50_000, weekIndex = 2) =>
  event(userId, "overspend.detected", {
    cycleId: CYCLE,
    weekIndex,
    categoryId: CATEGORY,
    priority: "want",
    weeklyLimitVnd: 200_000,
    spentVnd: 200_000 + excessVnd,
    excessVnd,
  });

const withdrawal = (userId: string) =>
  event(userId, "penalty_savings.withdrawal_detected", {
    bankAccountId: "77777777-7777-4777-8777-777777777777",
    transactionId: "88888888-8888-4888-8888-888888888888",
    amountVnd: 100_000,
    detectedBy: "receipt",
  });

const signed = (userId: string) =>
  event(userId, "contract.signed", { contractId: CYCLE, cycleId: CYCLE, version: 1 });

/** The instant week 2026-11-23 has ended; a week still running is never judged. */
const WEEK_END = new Date("2026-11-30T00:00:00.000Z");
const weekClosed = (userId: string, weekId: string, firstDay: string) =>
  event(userId, "week.closed", { weekId, firstDay, weekIndexInCycle: 1 }, `closed-${weekId}`);

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("rules records (PostgreSQL)", () => {
  const run = `records-${Date.now().toString(36)}`;
  let admin: ReturnType<typeof createDb>;
  const running = new Set<() => Promise<void>>();

  beforeAll(async () => {
    await (await openRulesStores(url!)).close();
    admin = createDb(url!);
  });
  afterAll(async () => {
    for (const stop of [...running]) await stop();
    await admin.close();
  });

  /** A new process: nothing but the database survives. */
  async function boot(deps: Partial<RulesDeps> & { at?: Date } = {}) {
    const opened = await openRulesStores(url!);
    const events: EventEnvelope[] = [];
    const clock = { now: deps.at ?? T0 };
    const app = createApp(config, {
      ...opened.stores,
      faultStore: ownUsersOnly(opened.stores.faultStore, run),
      publish: (e) => void events.push(e),
      now: () => clock.now,
      ...deps,
    });
    const stop = async () => {
      running.delete(stop);
      await app.close();
      await opened.close();
    };
    running.add(stop);
    const post = async (path: string, payload: object, userId?: string) => {
      const res = await app.inject({
        method: "POST",
        url: path,
        payload,
        headers: userId ? { "x-user-id": userId } : {},
      });
      expect(res.statusCode).toBe(200);
      return res.json().data;
    };
    const get = async (path: string, userId: string) =>
      (await app.inject({ method: "GET", url: path, headers: { "x-user-id": userId } })).json()
        .data;
    const penalties = async (userId: string) => (await get("/penalties", userId)).penalties;
    return { app, stores: opened.stores, events, clock, stop, post, get, penalties };
  }

  it("settles a first day once across restarts and concurrent closes", async () => {
    const user = `same-week-${run}`;
    const first = await boot({ at: WEEK_END });
    await first.post("/events/week-closed-reward", weekClosed(user, "w-a", "2026-11-23"));
    await first.stop();

    const second = await boot({ at: WEEK_END });
    const again = await second.post(
      "/events/week-closed-reward",
      weekClosed(user, "w-b", "2026-11-23"),
    );
    expect(again).toMatchObject({ duplicate: true, unlocked: false, waiting: false });
    expect((await second.stores.rewardStore.list(user)).map((r) => r.weekId)).toEqual(["w-a"]);

    // The database refuses the second of two inserts, whichever comes first.
    const record = (weekId: string) =>
      ({
        id: weekId,
        weekId,
        firstDay: "2026-11-23",
        carryOutVnd: 0,
        penaltyId: null,
      }) as never;
    const inserted = await Promise.all(
      ["w-c", "w-d"].map((id) => second.stores.weeklyPenaltyStore.insertOnce(user, record(id))),
    );
    expect(inserted.sort()).toEqual([false, true]);
    await second.stop();
  });

  it("migrates weeks already settled twice without removing any", async () => {
    const user = `legacy-${run}`;
    const migration = await readFile(
      new URL("../migrations/0006_one_settlement_per_week.sql", import.meta.url),
      "utf8",
    );
    const rollback = new Error("rollback");
    let marks: unknown[] = [];
    // All in one transaction that is rolled back, so the shared tables stay as they are.
    const done = admin.db.transaction(async (tx) => {
      for (const table of ["weekly_penalty", "reward_week"]) {
        await tx.execute(sql.raw(`DROP INDEX "rules"."${table}_one_per_first_day"`));
        await tx.execute(sql.raw(`ALTER TABLE "rules"."${table}" DROP COLUMN "repeated_week"`));
      }
      // The later row is the one that charged.
      for (const [weekId, computedAt, penaltyId] of [
        ["w-old-1", "2026-11-30T00:00:00.000Z", null],
        ["w-old-2", "2026-11-30T01:00:00.000Z", "p-1"],
      ]) {
        const record = JSON.stringify({ weekId, computedAt, penaltyId });
        await tx.execute(
          sql`INSERT INTO "rules"."weekly_penalty" ("user_id", "week_id", "first_day", "record")
            VALUES (${user}, ${weekId}, '2026-11-23', ${record}::jsonb)`,
        );
      }
      await tx.execute(sql.raw(migration));
      marks = (
        await tx.execute(
          sql`SELECT "week_id", "repeated_week" FROM "rules"."weekly_penalty"
            WHERE "user_id" = ${user} ORDER BY "week_id"`,
        )
      ).rows;
      throw rollback;
    });
    await expect(done).rejects.toBe(rollback);
    expect(marks).toEqual([
      { week_id: "w-old-1", repeated_week: true },
      { week_id: "w-old-2", repeated_week: false },
    ]);
  });

  it("keeps a retraction across restarts, and a reinstatement lifts it", async () => {
    const user = `retract-${run}`;
    const first = await boot();
    await first.post("/events/overspend-detected", overspend(user));
    const [before] = await first.penalties(user);
    await first.post("/events/overspend-detected", overspend(user, 0));
    await first.stop();

    const second = await boot();
    expect(await second.penalties(user)).toEqual([]);
    expect((await second.stores.penaltyStore.audit(user)).map((a) => a.action)).toEqual([
      "penalty.created",
      "penalty.retracted",
    ]);
    await second.post("/events/overspend-detected", overspend(user));
    expect(await second.penalties(user)).toMatchObject([
      { id: before.id, status: "due", amountVnd: before.amountVnd },
    ]);
    expect(second.events).toEqual([]);
    await second.stop();
  });

  it("remembers across restarts a removal that found no penalty", async () => {
    const user = `removal-${run}`;
    const first = await boot();
    const removed = { ...overspend(user, 0), occurredAt: new Date(T0.getTime() + 1).toISOString() };
    await first.post("/events/overspend-detected", removed);
    await first.stop();

    const second = await boot();
    await second.post("/events/overspend-detected", overspend(user));
    expect(await second.penalties(user)).toEqual([]);
    expect(second.events).toEqual([]);
    await second.stop();
  });

  it("keeps a penalty, its audit record and its debt, and never issues it twice", async () => {
    const user = `penalty-${run}`;
    const readWantList = async () => [{ categoryId: WANT, remainingLimitVnd: 30_000 }];
    const first = await boot({ readWantList });
    await first.post("/events/overspend-detected", overspend(user));
    const [before] = await first.penalties(user);
    expect(first.events.map((e) => e.type)).toEqual(["penalty.issued"]);
    await first.stop();

    const second = await boot({ readWantList });
    expect(await second.penalties(user)).toEqual([before]);
    expect(await second.post("/events/overspend-detected", overspend(user))).toMatchObject({
      duplicate: true,
      amountVnd: 50_000,
    });
    expect(await second.penalties(user)).toHaveLength(1);
    expect(second.events).toEqual([]);
    expect((await second.stores.penaltyStore.audit(user)).map((a) => a.action)).toEqual([
      "penalty.created",
    ]);
    expect(await second.stores.penaltyDebtStore.list(user)).toMatchObject([
      { penaltyId: before.id, penaltyVnd: 50_000, shortfallVnd: 20_000 },
    ]);
    expect(await second.stores.penaltyDebtStore.balance(user)).toBe(20_000);
    await second.stop();
  });

  it("still pays a penalty once per bank reference after a restart", async () => {
    const user = `paid-${run}`;
    const first = await boot({ resolveTransferCode: async (_u, r) => `MW-PH-W${r.weekIndex}X` });
    await first.post("/events/overspend-detected", overspend(user, 50_000, 1));
    await first.post("/events/overspend-detected", overspend(user, 50_000, 2));
    const receipt = (memo: string, receiptId: string) =>
      event(user, "receipt.parsed", {
        receiptId,
        bankTransactionRef: "FT-1",
        direction: "in",
        amountVnd: 50_000,
        currency: "VND",
        counterparty: null,
        source: "parser",
        fxProvisional: false,
        memo,
        bankAccountHint: "PEN",
        occurredAt: T0.toISOString(),
      });
    const paying = receipt("MW-PH-W1X", "99999999-9999-4999-8999-999999999991");
    expect(await first.post("/events/receipt-parsed", paying)).toMatchObject({ status: "paid" });
    await first.stop();

    const second = await boot();
    expect(await second.post("/events/receipt-parsed", paying)).toMatchObject({
      status: "ignored",
    });
    const reused = receipt("MW-PH-W2X", "99999999-9999-4999-8999-999999999992");
    expect(await second.post("/events/receipt-parsed", reused)).toMatchObject({
      status: "ignored",
    });
    expect((await second.penalties(user)).map((p: { status: string }) => p.status)).toEqual([
      "paid",
      "due",
    ]);
    expect(second.events).toEqual([]);
    await second.stop();
  });

  it("sends an owed penalty event after a restart, once", async () => {
    const user = `owed-${run}`;
    const first = await boot({
      publish: () => {
        throw new Error("bus down");
      },
    });
    await first.post("/events/overspend-detected", overspend(user));
    await first.stop();
    const second = await boot();
    await second.post("/events/overspend-detected", overspend(user));
    await second.post("/events/overspend-detected", overspend(user));
    expect(second.events.map((e) => e.type)).toEqual(["penalty.issued"]);
    await second.stop();
  });

  it("keeps the trial and its suspended penalties, and settles them once", async () => {
    const user = `trial-${run}`;
    const first = await boot();
    // As in production: the contract is stored before `contract.signed` goes out. A withdrawal
    // with no stored signed contract is not penalised.
    await first.post(
      "/events/cycle-opened",
      event(user, "cycle.opened", { cycleId: CYCLE, sequence: 1, firstDay: "2026-11-23" }),
    );
    await first.post("/contracts/sign", { cycleId: CYCLE }, user);
    await first.post("/events/contract-signed", signed(user));
    await first.post("/events/overspend-detected", overspend(user));
    await first.post("/events/penalty-savings-withdrawal", withdrawal(user));
    await first.stop();

    const second = await boot();
    expect(await second.post("/events/contract-signed", signed(user))).toEqual({ started: false });
    expect(await second.stores.trialStore.suspended(user)).toHaveLength(2);
    expect((await second.get("/penalties", user)).suspendedTotalVnd).toBeGreaterThan(50_000);
    const after = new Date(T0.getTime() + 60 * DAY);
    await second.app.runTrialJob!(after);
    const due = await second.penalties(user);
    expect(due.map((p: { status: string }) => p.status)).toEqual(["due", "due"]);
    await second.stop();

    const third = await boot();
    await third.app.runTrialJob!(after);
    await third.post("/events/overspend-detected", overspend(user));
    expect(await third.penalties(user)).toEqual(due);
    expect(third.events.filter((e) => e.userId === user)).toEqual([]);
    expect(await third.stores.trialStore.suspended(user)).toEqual([]);
    expect(await third.stores.trialStore.find(user)).toMatchObject({
      state: "settled",
      settledPublished: true,
    });
    await third.stop();
  });

  it("adds a suspended penalty to the trial ledger when a crash came between the two", async () => {
    const user = `torn-${run}`;
    const first = await boot();
    await first.post("/events/contract-signed", signed(user));
    const broken = first.stores.trialStore;
    broken.addSuspended = async () => {
      throw new Error("crash");
    };
    await first.app.inject({
      method: "POST",
      url: "/events/overspend-detected",
      payload: overspend(user),
    });
    await first.stop();

    const second = await boot();
    await second.post("/events/overspend-detected", overspend(user));
    expect(await second.penalties(user)).toHaveLength(1);
    expect(await second.stores.trialStore.suspended(user)).toMatchObject([{ amountVnd: 50_000 }]);
    await second.stop();
  });

  it("keeps the signed contract and the opened cycle", async () => {
    const user = `contract-${run}`;
    const first = await boot();
    await first.post(
      "/events/cycle-opened",
      event(user, "cycle.opened", { cycleId: CYCLE, sequence: 1, firstDay: "2026-11-23" }),
    );
    const { contract } = await first.post("/contracts/sign", { cycleId: CYCLE }, user);
    await first.stop();

    const second = await boot();
    expect(await second.post("/contracts/sign", { cycleId: CYCLE }, user)).toEqual({ contract });
    expect(await second.get("/contracts/status", user)).toMatchObject({
      cycleId: CYCLE,
      contractId: contract.id,
      contractRequired: false,
    });
    expect(second.events).toEqual([]);
    await second.stop();
  });

  it("penalises a withdrawal under a stored contract whose cycle never opened", async () => {
    const user = `unopened-${run}`;
    const first = await boot();
    const { contract } = await first.post("/contracts/sign", { cycleId: CYCLE }, user);
    await first.stop();

    const second = await boot();
    await second.post("/events/penalty-savings-withdrawal", withdrawal(user));
    expect(await second.penalties(user)).toMatchObject([
      { source: "withdrawal", contractId: contract.id },
    ]);
    expect(await second.stores.contractStore.allSigned(`${user}-other`)).toEqual([]);
    await second.stop();
  });

  it("locks the signed settings from the stored contracts, per user", async () => {
    const user = `lock-${run}`;
    const first = await boot();
    expect(await first.get("/internal/signed-cycle-lock", user)).toEqual({ locked: false });
    // Signed with no opened cycle: only the stored contract can tell.
    await first.post("/contracts/sign", { cycleId: CYCLE }, user);
    await first.stop();

    const second = await boot();
    expect(await second.get("/internal/signed-cycle-lock", user)).toEqual({ locked: true });
    expect(await second.get("/internal/signed-cycle-lock", `${user}-other`)).toEqual({
      locked: false,
    });
    expect(await second.stores.contractStore.findTerms(user, CYCLE)).toMatchObject({
      cycleWeeks: 4,
      overspendPercent: 100,
    });
    const surplus = {
      cycleId: CYCLE,
      totalVnd: 0,
      savingsVnd: 0,
      futurePurchasesVnd: 0,
      remainderVnd: 0,
      remainderTarget: "savings",
    };
    const closed = event(user, "cycle.closed", { cycleId: CYCLE, surplus });
    await second.post("/events/cycle-closed", closed);
    // A redelivery changes nothing.
    await second.post("/events/cycle-closed", closed);
    await second.stop();

    const third = await boot();
    expect(await third.get("/internal/signed-cycle-lock", user)).toEqual({ locked: false });
    await third.stop();
  });

  it("keeps a week waiting for its faults and issues its penalty once", async () => {
    const user = `weekly-${run}`;
    const settings = async () => ({
      thresholds: [{ points: 1, amountVnd: 20_000 }],
      weeklyCapVnd: 60_000,
    });
    const closed = weekClosed(user, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", "2026-11-23");
    const first = await boot({ readWeeklyPenaltySettings: settings });
    await first.post("/events/fault-detected", detected(user, "s1"));
    // Silence costs points only once the question was delivered.
    expect(await first.post("/events/urgent-sent", sentFor(detected(user, "s1")))).toEqual({
      applied: true,
    });
    // The week has ended: only the open fault keeps it waiting.
    first.clock.now = WEEK_END;
    expect(await first.post("/events/week-closed", closed)).toMatchObject({ waiting: true });
    await first.stop();

    const late = new Date(T0.getTime() + 30 * DAY);
    const second = await boot({ readWeeklyPenaltySettings: settings, at: late });
    await second.app.runFaultJob!(late);
    const issued = await second.penalties(user);
    expect(issued).toMatchObject([{ source: "monitoring", amountVnd: 20_000 }]);
    await second.stop();

    const third = await boot({ readWeeklyPenaltySettings: settings, at: late });
    expect(await third.post("/events/week-closed", closed)).toMatchObject({
      duplicate: true,
      penaltyId: issued[0].id,
    });
    await third.app.runFaultJob!(late);
    expect(await third.penalties(user)).toEqual(issued);
    await third.stop();
  });

  it("keeps a reward week and does not unlock it twice", async () => {
    const user = `reward-${run}`;
    const readRewardSettings = async () => ({
      cleanStreakDays: 7,
      unlockAmountVnd: 80_000,
      categoryId: null,
    });
    const closed = weekClosed(user, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", "2026-11-23");
    const first = await boot({ readRewardSettings, at: WEEK_END });
    expect(await first.post("/events/week-closed-reward", closed)).toMatchObject({
      unlocked: true,
    });
    await first.stop();
    const second = await boot({ readRewardSettings });
    expect(await second.post("/events/week-closed-reward", closed)).toMatchObject({
      unlocked: true,
      duplicate: true,
    });
    expect(second.events).toEqual([]);
    await second.stop();
  });

  it("keeps a re-judged reward week after a late special-mode declaration", async () => {
    const user = `rejudge-${run}`;
    const weekId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
    const readRewardSettings = async () => ({
      cleanStreakDays: 28,
      unlockAmountVnd: 80_000,
      categoryId: null,
    });
    const first = await boot({ readRewardSettings, at: WEEK_END });
    await first.post("/events/week-closed-reward", weekClosed(user, weekId, "2026-11-23"));
    await first.post(
      "/events/special-mode",
      event(user, "special_mode.started", {
        periodId: "99999999-9999-4999-8999-999999999999",
        kind: "sick",
        from: "2026-11-24T00:00:00.000Z",
        to: "2026-11-25T00:00:00.000Z",
        retroactive: true,
      }),
    );
    await first.stop();
    const second = await boot();
    expect(await second.stores.rewardStore.find(user, weekId)).toMatchObject({
      neutral: true,
      cleanWeeks: 0,
      rejudgments: [{ before: { clean: true, cleanWeeks: 1 } }],
    });
    await second.stop();
  });

  it("keeps evidence sealed and purges it after its retention", async () => {
    const user = `evidence-${run}`;
    const deps = {
      evidenceSealKey: Buffer.alloc(32, 1),
      readEvidence: async () => ({
        kind: "device_error" as const,
        startAt: T0.toISOString(),
        endAt: null,
        timeText: "03:00",
        timeSource: "content" as const,
        text: "log 03:00",
        contentMatches: true,
      }),
    };
    const first = await boot(deps);
    await first.post("/events/fault-detected", detected(user, "s1"));
    const { faults } = await first.get("/faults", user);
    await first.post(
      `/faults/${faults[0].id}/answer`,
      {
        reasonRef: "ticket-1",
        files: [{ name: "a.png", mimeType: "image/png", dataBase64: PNG.toString("base64") }],
      },
      user,
    );
    await first.stop();

    const second = await boot(deps);
    const stored = await second.stores.evidenceStore.listByFault(user, faults[0].id);
    expect(stored).toMatchObject([{ kind: "device_error", mimeType: "image/png" }]);
    expect(stored[0]!.sealed.includes(Buffer.from("secret-bytes"))).toBe(false);
    // A review reads the facts alone; the file bytes stay in the database.
    const facts = await second.stores.evidenceStore.factsByFault(user, faults[0].id);
    expect(facts).toEqual(stored.map(({ sealed: _sealed, ...rest }) => rest));
    await second.post(
      "/events/incident",
      event(
        user,
        "incident.declared",
        {
          incidentId: `evidence-incident-${run}`,
          startsAt: new Date(T0.getTime() - MIN).toISOString(),
          endsAt: new Date(T0.getTime() + MIN).toISOString(),
          scope: [user],
        },
        `declared-${user}`,
      ),
    );
    await second.app.runEvidencePurge!(new Date(T0.getTime() + 3650 * DAY));
    expect(await second.stores.evidenceStore.listByFault(user, faults[0].id)).toEqual([]);
    await second.stop();
  });

  it("keeps an incident: a later fault inside it is waived after a restart", async () => {
    const user = `incident-${run}`;
    const id = `incident-${run}`;
    const window = {
      incidentId: id,
      startsAt: new Date(T0.getTime() - HOUR).toISOString(),
      endsAt: null,
      scope: [user],
    };
    const first = await boot();
    await first.post("/events/incident", event(user, "incident.declared", window, "d1"));
    await first.stop();

    const second = await boot();
    await second.post("/events/fault-detected", detected(user, "s1"));
    expect((await second.get("/faults", user)).faults[0]).toMatchObject({
      status: "final",
      outcome: "waived_system",
      systemCause: `incident:${id}`,
    });
    await second.post(
      "/events/incident",
      event(user, "incident.ended", { incidentId: id, endsAt: T0.toISOString() }, "e1"),
    );
    await second.stop();

    const third = await boot();
    await third.post("/events/fault-detected", detected(user, "s2", 5 * MIN));
    const faults = (await third.get("/faults", user)).faults;
    expect(faults[0]).toMatchObject({ signalRef: "s2", status: "pending_reason" });
    await third.stop();
  });

  it("lets the service role see only one user and never rewrite the money trail", async () => {
    const user = `rls-${run}`;
    const app = await boot();
    await app.post("/events/overspend-detected", overspend(user));
    await app.stop();
    const asRole = (statement: ReturnType<typeof sql>) =>
      admin.db.transaction(async (tx) => {
        await tx.execute(sql.raw("SET LOCAL ROLE rules_app"));
        await tx.execute(sql`SELECT set_config('app.user_id', 'nobody', true)`);
        return tx.execute(statement);
      });
    await boot().then(async (again) => {
      await again.post("/events/overspend-detected", overspend(user, 0, 3));
      await again.stop();
    });
    for (const table of ["penalty", "penalty_audit", "overspend_removal"]) {
      const rows = await asRole(
        sql`SELECT * FROM ${sql.raw(`rules.${table}`)} WHERE user_id = ${user}`,
      );
      expect(rows.rows).toEqual([]);
    }
    for (const statement of [
      sql`UPDATE rules.penalty_audit SET penalty_id = 'x'`,
      sql`DELETE FROM rules.penalty_audit`,
      sql`DELETE FROM rules.penalty`,
      sql`DELETE FROM rules.overspend_removal`,
      sql`UPDATE rules.penalty_debt SET shortfall_vnd = 0`,
      sql`UPDATE rules.contract SET version = 9`,
    ]) {
      await expect(asRole(statement)).rejects.toThrow();
    }
  });
});
