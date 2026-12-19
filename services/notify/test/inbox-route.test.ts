import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { InboxResponseSchema, type OutboundMessage } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryInbox } from "../src/dispatch/dispatcher";
import { InMemoryQuestionStore } from "../src/questions/question-service";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "demo-user";
const OTHER = "someone-else";

function message(n: number, over: Partial<OutboundMessage> = {}): OutboundMessage {
  const minute = String(n % 60).padStart(2, "0");
  return {
    id: `m${n}`,
    class: "digest",
    message: { key: "notify.digest.morning", params: { count: n } },
    locale: "vi",
    sourceService: "schedule",
    isWakeUp: false,
    createdAt: `2026-11-${String((n % 20) + 1).padStart(2, "0")}T00:${minute}:00.000Z`,
    ...over,
  };
}

async function setup(count: number) {
  const inbox = new InMemoryInbox();
  const questions = new InMemoryQuestionStore();
  // Added out of order on purpose: page order must not depend on insertion order.
  for (let n = count; n >= 1; n--) {
    await inbox.add(USER, { message: message(n), pendingDigest: false });
  }
  await inbox.add(OTHER, { message: message(900), pendingDigest: false });
  return { app: createApp(config, { inbox, questionStore: questions }), inbox, questions };
}

type App = Awaited<ReturnType<typeof setup>>["app"];
const get = (app: App, url: string, user: string | null = USER) =>
  app.inject({ method: "GET", url, headers: user ? { "x-user-id": user } : {} });

function parseInbox(raw: unknown) {
  const parsed = InboxResponseSchema.parse(raw);
  if (!parsed.ok) throw new Error("expected an ok response");
  return parsed;
}

describe("GET /inbox", () => {
  it("requires the forwarded user id", async () => {
    expect((await get((await setup(1)).app, "/inbox", null)).statusCode).toBe(401);
  });

  it("is mounted with no deps and answers an empty inbox", async () => {
    const res = await createApp(config).inject({
      method: "GET",
      url: "/inbox",
      headers: { "x-user-id": USER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, data: { items: [], nextCursor: null } });
  });

  it("returns a body that parses with the shared schema, own items only", async () => {
    const { app } = await setup(3);
    const res = await get(app, "/inbox");
    expect(res.statusCode).toBe(200);
    const body = parseInbox(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.items).toHaveLength(3);
    expect(body.data.items.map((i) => i.id)).not.toContain("m900");
    expect(body.data.items[0]).toMatchObject({
      class: "digest",
      messageKey: "notify.digest.morning",
      question: null,
    });
  });

  it("joins the question of a question message and filters", async () => {
    const { app, inbox, questions } = await setup(0);
    questions.create({
      userId: USER,
      question: {
        id: "q1",
        sourceService: "budget",
        kind: "budget_category",
        options: [{ value: "food", labelKey: "o.food" }],
        expiresAt: "2026-12-01T00:00:00.000Z",
        state: "delivered",
      },
    });
    await inbox.add(USER, {
      message: message(1, { id: "question-q1", class: "question", sourceService: "budget" }),
      pendingDigest: false,
    });
    const body = (await get(app, "/inbox?state=delivered")).json();
    expect(parseInbox(body)).toMatchObject({ ok: true });
    expect(body.data.items[0].question.id).toBe("q1");
    expect((await get(app, "/inbox?state=answered")).json().data.items).toHaveLength(0);
    expect((await get(app, "/inbox?service=schedule")).json().data.items).toHaveLength(0);
    expect((await get(app, "/inbox?service=budget")).json().data.items).toHaveLength(1);
  });

  it("paginates newest first without gaps or repeats", async () => {
    const { app } = await setup(45);
    const seen: string[] = [];
    let url = "/inbox?limit=20";
    for (let i = 0; i < 5; i++) {
      const body = (await get(app, url)).json();
      expect(body.data.items.length).toBeLessThanOrEqual(20);
      seen.push(...body.data.items.map((x: { id: string }) => x.id));
      if (body.data.nextCursor === null) break;
      url = `/inbox?limit=20&cursor=${body.data.nextCursor}`;
    }
    expect(seen).toHaveLength(45);
    expect(new Set(seen).size).toBe(45);
    const all = (await get(app, "/inbox?limit=100")).json().data.items;
    const dates = all.map((x: { createdAt: string }) => x.createdAt);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it("caps the page size and rejects bad input", async () => {
    const { app } = await setup(120);
    expect((await get(app, "/inbox?limit=500")).json().data.items).toHaveLength(100);
    expect((await get(app, "/inbox")).json().data.items).toHaveLength(50);
    expect((await get(app, "/inbox?limit=0")).statusCode).toBe(400);
    expect((await get(app, "/inbox?cursor=!!")).statusCode).toBe(400);
    expect((await get(app, "/inbox?state=bogus")).statusCode).toBe(400);
  });

  it("serves pages from a per-user ordered index", async () => {
    const { inbox } = await setup(30);
    const page = await inbox.page(USER, { limit: 5, after: null });
    expect(page.items).toHaveLength(5);
    expect(page.next).not.toBeNull();
  });
});

describe("GET /inbox topic and awaitingAnswer filters", () => {
  const cases: Array<[string, Partial<OutboundMessage>, string]> = [
    ["explicit topic wins", { sourceService: "budget", topic: "routine" }, "routine"],
    [
      "wake-up is a routine",
      { sourceService: "schedule", isWakeUp: true, class: "urgent" },
      "routine",
    ],
    ["digest is a task", { sourceService: "notify", class: "digest" }, "task"],
    ["schedule is a task", { sourceService: "schedule", class: "timed" }, "task"],
    ["monitor is a task", { sourceService: "monitor", class: "urgent" }, "task"],
    ["budget is money", { sourceService: "budget", class: "timed" }, "money"],
    ["ingest is money", { sourceService: "ingest", class: "timed" }, "money"],
    ["rules is money", { sourceService: "rules", class: "urgent" }, "money"],
    ["identity is other", { sourceService: "identity", class: "timed" }, "other"],
  ];
  it.each(cases)("topic rule: %s", async (_n, over, topic) => {
    const inbox = new InMemoryInbox();
    await inbox.add(USER, { message: message(1, over), pendingDigest: false });
    const app = createApp(config, { inbox, questionStore: new InMemoryQuestionStore() });
    const body = parseInbox((await get(app, "/inbox")).json());
    expect(body.data.items[0]!.topic).toBe(topic);
    const hit = parseInbox((await get(app, `/inbox?topic=${topic}`)).json());
    expect(hit.data.items).toHaveLength(1);
    const other = topic === "task" ? "money" : "task";
    const miss = parseInbox((await get(app, `/inbox?topic=${other}`)).json());
    expect(miss.data.items).toHaveLength(0);
  });

  it("pages with a cursor under the topic filter", async () => {
    const inbox = new InMemoryInbox();
    for (let n = 1; n <= 9; n++) {
      await inbox.add(USER, {
        message: message(n, { class: "timed", sourceService: n % 3 === 0 ? "budget" : "schedule" }),
        pendingDigest: false,
      });
    }
    const app = createApp(config, { inbox, questionStore: new InMemoryQuestionStore() });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const url: string = `/inbox?topic=task&limit=2${cursor ? `&cursor=${cursor}` : ""}`;
      const page = parseInbox((await get(app, url)).json());
      seen.push(...page.data.items.map((i) => i.id));
      cursor = page.data.nextCursor;
    } while (cursor);
    expect(seen.sort()).toEqual(["m1", "m2", "m4", "m5", "m7", "m8"]);
  });

  it("awaitingAnswer keeps open questions only, with paging", async () => {
    const inbox = new InMemoryInbox();
    const questions = new InMemoryQuestionStore();
    const states = [
      "created",
      "delivered",
      "delivered_inbox_only",
      "answered",
      "expired",
      "cancelled",
      "delivered",
      "created",
    ] as const;
    for (const [i, state] of states.entries()) {
      const n = i + 1;
      questions.create({
        userId: USER,
        question: {
          id: `q${n}`,
          sourceService: "budget",
          kind: "budget_category",
          options: [{ value: "food", labelKey: "o.food" }],
          expiresAt: "2026-12-01T00:00:00.000Z",
          state,
        },
      });
      await inbox.add(USER, {
        message: message(n, { id: `question-q${n}`, class: "question", sourceService: "budget" }),
        pendingDigest: false,
      });
    }
    await inbox.add(USER, { message: message(9), pendingDigest: false });
    const app = createApp(config, { inbox, questionStore: questions });
    const ids = async (query: string) => {
      const out: string[] = [];
      let cursor: string | null = null;
      do {
        const url: string = `/inbox?${query}&limit=2${cursor ? `&cursor=${cursor}` : ""}`;
        const page = parseInbox((await get(app, url)).json());
        out.push(...page.data.items.map((i) => i.id));
        cursor = page.data.nextCursor;
      } while (cursor);
      return out.sort();
    };
    expect(await ids("awaitingAnswer=true")).toEqual([
      "question-q1",
      "question-q2",
      "question-q3",
      "question-q7",
      "question-q8",
    ]);
    expect(await ids("awaitingAnswer=false")).toEqual([
      "m9",
      "question-q4",
      "question-q5",
      "question-q6",
    ]);
    expect(await ids("awaitingAnswer=true&topic=money")).toHaveLength(5);
    expect((await get(app, "/inbox?awaitingAnswer=maybe")).statusCode).toBe(400);
    expect((await get(app, "/inbox?topic=nope")).statusCode).toBe(400);
  });
});
