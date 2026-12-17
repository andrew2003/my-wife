import { SETTINGS, type SetupProgressResponseSchema } from "@my-wife/contracts";
import { describe, expect, it, vi as vitest } from "vitest";
import type { z } from "zod";
import {
  buildAnswers,
  doneSteps,
  loadSampleCycle,
  loadSetup,
  missingCount,
  pickLanguage,
  QUESTIONS,
  resumeStepNumber,
  savedValues,
  submitQuestions,
  type FormValues,
} from "../lib/onboarding";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Items = Extract<z.infer<typeof SetupProgressResponseSchema>, { ok: true }>["data"]["items"];
const item = (step: Items[number]["step"], status: Items[number]["status"], required: boolean) => ({
  step,
  status,
  checked: false,
  required,
});

const KEYS = [
  "routine.wake.time",
  "routine.sleep.start",
  "schedule.work_start",
  "schedule.work_end",
  "schedule.best_focus_start",
  "schedule.best_focus_end",
  "budget.cycle_total_vnd",
  "budget.cycle_weeks",
  "budget.fixed_costs_note",
  "budget.first_account_bank",
] as const;

describe("step 2 fields", () => {
  it("asks exactly the ten answers, in the order of the artboard", () => {
    expect(QUESTIONS.map((q) => q.key)).toEqual([...KEYS]);
    expect(QUESTIONS.map((q) => q.type)).toEqual([
      ...Array<string>(6).fill("time"),
      "money",
      "count",
      "text",
      "text",
    ]);
    expect(QUESTIONS.map((q) => ("maxLength" in q ? q.maxLength : null)).slice(8)).toEqual([
      500, 100,
    ]);
  });
});

describe("savedValues", () => {
  it("shows only values that differ from the registry default", () => {
    const defaults = Object.fromEntries(KEYS.map((k) => [k, SETTINGS[k].default]));
    expect(savedValues(defaults)).toEqual({});
    expect(
      savedValues({
        ...defaults,
        "routine.wake.time": "06:30",
        "budget.cycle_total_vnd": 9_000_000,
        "budget.cycle_weeks": 5,
        "budget.first_account_bank": "ACB",
      }),
    ).toEqual({
      "routine.wake.time": "06:30",
      "budget.cycle_total_vnd": "9000000",
      "budget.cycle_weeks": "5",
      "budget.first_account_bank": "ACB",
    });
  });
});

describe("buildAnswers", () => {
  const cases: [string, FormValues, FormValues, object][] = [
    ["nothing filled", {}, {}, {}],
    [
      "blank fields are omitted",
      { "routine.wake.time": "", "budget.fixed_costs_note": "  " },
      {},
      {},
    ],
    [
      "typed answers",
      {
        "routine.wake.time": "06:30",
        "budget.cycle_total_vnd": "9000000",
        "budget.cycle_weeks": "5",
      },
      {},
      {
        "routine.wake.time": "06:30",
        "budget.cycle_total_vnd": 9_000_000,
        "budget.cycle_weeks": 5,
      },
    ],
    ["budget 0 counts as not given", { "budget.cycle_total_vnd": "0" }, {}, {}],
    [
      "a saved budget set to 0 is reset",
      { "budget.cycle_total_vnd": "0" },
      { "budget.cycle_total_vnd": "9000000" },
      { "budget.cycle_total_vnd": 0 },
    ],
    [
      "money keeps digits only",
      { "budget.cycle_total_vnd": "9a00 0 VND" },
      {},
      { "budget.cycle_total_vnd": 9000 },
    ],
    [
      "unchanged saved answers are not sent again",
      { "routine.wake.time": "06:30" },
      { "routine.wake.time": "06:30" },
      {},
    ],
    [
      "cleared saved answers send the registry default",
      { "routine.wake.time": "", "budget.cycle_weeks": "", "budget.first_account_bank": "" },
      {
        "routine.wake.time": "06:30",
        "budget.cycle_weeks": "5",
        "budget.first_account_bank": "ACB",
      },
      { "routine.wake.time": "06:00", "budget.cycle_weeks": 4, "budget.first_account_bank": "" },
    ],
    [
      "text is trimmed",
      { "budget.fixed_costs_note": " Rent " },
      {},
      { "budget.fixed_costs_note": "Rent" },
    ],
  ];
  it.each(cases)("%s", (_name, form, saved, answers) => {
    expect(buildAnswers(form, saved)).toEqual({ ok: true, answers });
  });

  it.each<[keyof FormValues, string]>([
    ["routine.wake.time", "25:99"],
    ["budget.cycle_weeks", "0"],
    ["budget.fixed_costs_note", "x".repeat(501)],
    ["budget.first_account_bank", "x".repeat(101)],
  ])("refuses an invalid %s and names it", (key, value) => {
    expect(buildAnswers({ [key]: value }, {})).toEqual({ ok: false, keys: [key] });
  });
});

describe("resume step and done numbers", () => {
  const ALL = [
    "tour",
    "qa_templates",
    "connect_channel",
    "llm_key",
    "time_zone",
    "notifications_camera_install",
    "do_not_disturb",
    "receipt_email_commitment",
    "forwarding_confirmation",
    "mail_forwarding",
    "sign_contract",
  ] as const;
  /** Every item done except the pending ones. */
  const progress = (...pending: Items[number]["step"][]): Items =>
    ALL.map((step) => item(step, pending.includes(step) ? "pending" : "done", true));

  it.each<[string, Items, number]>([
    ["a fresh account", progress(...ALL), 1],
    ["step 2 open", progress("qa_templates", "llm_key"), 2],
    ["a required connection open", progress("time_zone", "mail_forwarding"), 3],
    // Identity would answer `mail_forwarding` here.
    ["step 3 not continued", progress("do_not_disturb", "mail_forwarding", "sign_contract"), 3],
    ["bank mail open", progress("mail_forwarding", "sign_contract"), 4],
    ["the receipt commitment open", progress("receipt_email_commitment", "sign_contract"), 4],
    ["forwarding not confirmed", progress("forwarding_confirmation", "sign_contract"), 4],
    ["only the contract open", progress("sign_contract"), 5],
    ["nothing open", progress(), 5],
    [
      "skipped optional items",
      [item("tour", "skipped", false), ...progress("llm_key").slice(1)],
      3,
    ],
    ["an item no step shows", [item("demo_account", "pending", false), ...progress()], 5],
  ])("resumes %s", (_name, items, number) => {
    expect(resumeStepNumber(items)).toBe(number);
  });

  it.each<[string, Items, number[]]>([
    ["nothing", [item("tour", "pending", false)], []],
    [
      "optional steps done or skipped",
      [item("tour", "skipped", false), item("qa_templates", "done", false)],
      [1, 2],
    ],
    [
      "step 3 needs every required item",
      [
        item("connect_channel", "done", true),
        item("llm_key", "done", true),
        item("notifications_camera_install", "pending", true),
      ],
      [],
    ],
    [
      "required steps done",
      [
        item("connect_channel", "done", true),
        item("llm_key", "done", true),
        item("notifications_camera_install", "done", true),
        item("time_zone", "done", true),
        item("receipt_email_commitment", "done", false),
        item("forwarding_confirmation", "done", false),
        item("mail_forwarding", "done", true),
        item("do_not_disturb", "done", false),
        item("sign_contract", "done", true),
      ],
      [3, 4, 5],
    ],
    ["a skipped required item is not done", [item("mail_forwarding", "skipped", true)], []],
  ])("%s", (_name, items, done) => {
    expect([...doneSteps(items)].sort()).toEqual(done);
  });

  it("counts the required items left in a step", () => {
    const missing = ["llm_key", "connect_channel", "mail_forwarding", "sign_contract"] as const;
    expect(missingCount(3, [...missing])).toBe(2);
    expect(missingCount(4, [...missing])).toBe(1);
    expect(missingCount(1, [...missing])).toBe(0);
  });
});

describe("pickLanguage", () => {
  it("switches at once and keeps the choice when saved", async () => {
    const applied: string[] = [];
    const fetch = vitest.fn(async (_u: string, _i: RequestInit) =>
      json(200, { ok: true, data: { locale: "en" } }),
    );
    const ok = await pickLanguage("en", "vi", (l) => applied.push(l), fetch as never);
    expect(ok).toBe(true);
    expect(applied).toEqual(["en"]);
    expect(fetch.mock.calls[0]![0]).toBe("/api/profile/locale");
    expect(fetch.mock.calls[0]![1].method).toBe("PUT");
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({ locale: "en" });
  });

  it.each([
    ["a refusal", async () => json(503, { ok: false })],
    [
      "a network error",
      async () => {
        throw new Error("down");
      },
    ],
  ])("goes back after %s", async (_name, fetch) => {
    const applied: string[] = [];
    expect(await pickLanguage("en", "vi", (l) => applied.push(l), fetch as never)).toBe(false);
    expect(applied).toEqual(["en", "vi"]);
  });
});

function gateway(overrides: Record<string, () => Response> = {}) {
  const calls: { key: string; body?: unknown }[] = [];
  const f = async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    calls.push({ key, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return overrides[key]?.() ?? json(200, { ok: true, data: {} });
  };
  return { f: f as never, calls };
}

describe("submitQuestions", () => {
  it("saves the answers, then completes the step", async () => {
    const g = gateway();
    const result = await submitQuestions({ "routine.wake.time": "06:30" }, {}, false, g.f);
    expect(result).toEqual({ ok: true });
    expect(g.calls).toEqual([
      {
        key: "POST /api/onboarding/setup-answers",
        body: { answers: { "routine.wake.time": "06:30" } },
      },
      { key: "POST /api/onboarding/steps", body: { step: "qa_templates", skipped: false } },
    ]);
  });

  it("sends no empty answers object", async () => {
    const g = gateway();
    await submitQuestions({}, {}, false, g.f);
    expect(g.calls.map((c) => c.key)).toEqual(["POST /api/onboarding/steps"]);
  });

  it("saves nothing on Skip, even with a filled form", async () => {
    const g = gateway();
    await submitQuestions({ "budget.cycle_weeks": "0" }, {}, true, g.f);
    expect(g.calls).toEqual([
      { key: "POST /api/onboarding/steps", body: { step: "qa_templates", skipped: true } },
    ]);
  });

  it("calls nothing when a value is invalid", async () => {
    const g = gateway();
    expect(await submitQuestions({ "budget.cycle_weeks": "0" }, {}, false, g.f)).toEqual({
      ok: false,
      errorKey: "onboarding.error.invalid",
      keys: ["budget.cycle_weeks"],
    });
    expect(g.calls).toEqual([]);
  });

  it("names the sent fields when the server refuses them, and keeps the step open", async () => {
    const g = gateway({
      "POST /api/onboarding/setup-answers": () =>
        json(400, { ok: false, error: { code: "identity.invalid_setting" } }),
    });
    expect(await submitQuestions({ "budget.cycle_weeks": "4" }, {}, false, g.f)).toEqual({
      ok: false,
      errorKey: "onboarding.error.invalid",
      keys: ["budget.cycle_weeks"],
    });
    expect(g.calls).toHaveLength(1);
  });

  it("reports a failed save", async () => {
    const g = gateway({ "POST /api/onboarding/steps": () => json(503, { ok: false }) });
    expect(await submitQuestions({}, {}, false, g.f)).toEqual({
      ok: false,
      errorKey: "onboarding.error.save",
    });
  });
});

describe("loadSetup", () => {
  const progress = {
    state: "onboarding",
    items: [item("tour", "pending", false)],
    resumeStep: "tour",
    missing: [],
  };
  const values = { "budget.cycle_weeks": 4 };
  const ok = {
    "GET /api/onboarding/progress": () => json(200, { ok: true, data: progress }),
    "GET /api/settings": () => json(200, { ok: true, data: { values } }),
  };

  it("reads progress and settings", async () => {
    expect(await loadSetup(gateway(ok).f)).toEqual({ progress, values });
  });

  it.each(Object.keys(ok))("fails when %s is unreachable", async (key) => {
    expect(await loadSetup(gateway({ ...ok, [key]: () => json(502, {}) }).f)).toBeNull();
  });
});

describe("loadSampleCycle", () => {
  const data = { cycle: { id: "c", weeks: 4, firstDay: "2026-12-17" }, categories: [] };

  it("waits for the draft to be generated", async () => {
    let n = 0;
    const g = gateway({
      "GET /api/budget/sample-cycle": () =>
        ++n < 3 ? json(404, { ok: false }) : json(200, { ok: true, data }),
    });
    const sleep = vitest.fn(async () => {});
    expect(await loadSampleCycle({ fetch: g.f, sleep })).toEqual(data);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("gives up after the attempts", async () => {
    const g = gateway({ "GET /api/budget/sample-cycle": () => json(404, { ok: false }) });
    const found = await loadSampleCycle({ fetch: g.f, sleep: async () => {}, attempts: 3 });
    expect(found).toBeNull();
    expect(g.calls).toHaveLength(3);
  });
});
