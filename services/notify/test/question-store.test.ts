import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { EVENT_SCHEMA_VERSION } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createDb } from "@my-wife/service-kit";
import type { PublishedEvent } from "../src/channels/channel-service";
import { migrate } from "../src/migrate";
import { createDrizzleQuestionStore } from "../src/questions/drizzle-question-store";
import { QuestionService } from "../src/questions/question-service";

const url = process.env.DATABASE_URL;

const ask = (id: string, expiresAt: string) => ({
  id: `evt-${id}`,
  occurredAt: "2026-11-02T00:00:00.000Z",
  userId: "u1",
  schemaVersion: EVENT_SCHEMA_VERSION,
  type: "ask.budget_category",
  payload: {
    questionId: id,
    kind: "budget_category",
    subjectRef: "txn-1",
    options: [{ value: "food", labelKey: "notify.option.food" }],
    expiresAt,
    params: {},
  },
});

describe.skipIf(!url)("question store (PostgreSQL)", () => {
  const clock = new SimClock("2026-11-02T00:00:00.000Z");
  const events: PublishedEvent[] = [];
  /** One service process: a fresh pool and service over the same database. */
  function start() {
    const handle = createDb(url!);
    const store = createDrizzleQuestionStore(handle.db);
    const service = new QuestionService({
      store,
      clock,
      defaultLocale: "en",
      publish: async (e) => void events.push(e),
      deliver: async () => {},
    });
    return { handle, store, service };
  }

  beforeAll(async () => {
    const handle = createDb(url!);
    await migrate(handle.db);
    await handle.db.execute(sql.raw("DELETE FROM notify.question"));
    await handle.close();
  });
  afterAll(async () => {
    const handle = createDb(url!);
    await handle.db.execute(sql.raw("DELETE FROM notify.question"));
    await handle.close();
  });

  it("keeps a pending question across a restart, so it can still be answered", async () => {
    const first = start();
    await first.service.handleEvent(ask("p1", "2026-11-05T00:00:00.000Z"));
    await first.handle.close();

    const second = start();
    const stored = await second.store.get("p1");
    expect(stored?.question.state).toBe("delivered");
    expect(stored?.subjectRef).toBe("txn-1");
    expect(await second.service.answer("u1", "p1", "food", "web")).toBe(true);
    expect(await second.service.answer("u1", "p1", "food", "web")).toBe(false);
    await second.handle.close();
  });

  it("keeps a pending question across a restart, so it can still be closed", async () => {
    const first = start();
    await first.service.handleEvent(ask("p2", "2026-11-05T00:00:00.000Z"));
    await first.handle.close();

    const second = start();
    expect(await second.store.transition("p2", ["delivered"], "cancelled")).toBe(true);
    expect((await second.store.get("p2"))?.question.state).toBe("cancelled");
    await second.handle.close();
  });

  it("ignores a redelivered ask and expires a due question once, across two processes", async () => {
    const a = start();
    const b = start();
    await a.service.handleEvent(ask("p3", "2026-11-03T00:00:00.000Z"));
    await b.service.handleEvent(ask("p3", "2026-11-03T00:00:00.000Z"));
    await clock.advanceBy(2 * 24 * 60 * 60 * 1000);
    const counts = await Promise.all([a.service.expireDue(), b.service.expireDue()]);
    expect(counts.reduce((x, y) => x + y, 0)).toBe(1);
    expect(events.filter((e) => e.name === "notify.question_expired")).toHaveLength(1);
    expect((await a.store.listByState(["expired"])).map((r) => r.question.id)).toContain("p3");
    await a.handle.close();
    await b.handle.close();
  });

  it("hides questions from the app role unless a user or the sweep job is set", async () => {
    const a = start();
    await a.service.handleEvent(ask("p4", "2026-12-05T00:00:00.000Z"));
    const count = (setting: string, value: string) =>
      a.handle.db.transaction(async (tx) => {
        await tx.execute(sql.raw("SET LOCAL ROLE notify_app"));
        await tx.execute(sql`SELECT set_config(${setting}, ${value}, true)`);
        const r = await tx.execute<{ n: string }>(
          sql.raw("SELECT count(*) AS n FROM notify.question WHERE id = 'p4'"),
        );
        return Number(r.rows[0]!.n);
      });
    expect(await count("app.user_id", "u2")).toBe(0);
    expect(await count("app.user_id", "u1")).toBe(1);
    expect(await count("app.job", "sweep")).toBe(1);
    await a.handle.close();
  });

  it("expires a due question when the service connects as a non-superuser", async () => {
    const admin = createDb(url!);
    await admin.db.execute(sql.raw("DROP ROLE IF EXISTS notify_rls_probe"));
    await admin.db.execute(
      sql.raw("CREATE ROLE notify_rls_probe LOGIN PASSWORD 'probe' NOSUPERUSER NOBYPASSRLS"),
    );
    await admin.db.execute(sql.raw("GRANT notify_app TO notify_rls_probe"));
    await admin.db.execute(sql.raw("GRANT USAGE ON SCHEMA notify TO notify_rls_probe"));
    const probeUrl = new URL(url!);
    probeUrl.username = "notify_rls_probe";
    probeUrl.password = "probe";
    const handle = createDb(probeUrl.toString());
    const events: PublishedEvent[] = [];
    const service = new QuestionService({
      store: createDrizzleQuestionStore(handle.db),
      clock,
      defaultLocale: "en",
      publish: async (e) => void events.push(e),
      deliver: async () => {},
    });
    await service.handleEvent(ask("p5", "2026-11-03T00:00:00.000Z"));
    expect(await service.expireDue()).toBe(1);
    expect(events.map((e) => e.name)).toEqual(["notify.question_expired"]);
    await handle.close();
    await admin.db.execute(sql.raw("REVOKE ALL ON SCHEMA notify FROM notify_rls_probe"));
    await admin.db.execute(sql.raw("DROP OWNED BY notify_rls_probe"));
    await admin.db.execute(sql.raw("DROP ROLE notify_rls_probe"));
    await admin.close();
  });
});
