import type {
  ContractStatus,
  EvidenceCatalogueRow,
  FaultEntry,
  FaultSummary,
  OverLimitItem,
  RewardProgress,
  WeeklyPenalties,
} from "@my-wife/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  BudgetPenaltiesView,
  type BudgetPenaltiesViewProps,
} from "../components/budget-penalties-view";
import {
  answerErrorKey,
  answerHint,
  canSendAnswer,
  catalogueRows,
  currentRules,
  draftFor,
  emptyDraft,
  faultCard,
  filterCount,
  loadFaultList,
  sortFaults,
  loadPenaltiesScreen,
  overLimitRows,
  patchDraft,
  penaltyRows,
  precheckFile,
  reloadFaults,
  renderText,
  rewardModel,
  ruleLines,
  submitAnswer,
  tiles,
  weekCloseDay,
  withReload,
  type PenaltiesData,
} from "../lib/budget-penalties";
import { createAnswerSender } from "../lib/evidence-consent";
import { translate } from "../lib/i18n";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (data: unknown) => json(200, { ok: true, data });

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ZONE = "Asia/Ho_Chi_Minh";
// Saturday 28/11 09:35 local.

const fault = (over: Partial<FaultEntry>): FaultEntry => ({
  id: ID(1),
  type: "tab_away",
  occurredAt: "2026-11-28T02:26:00.000Z",
  signalRef: "s1",
  reasonRef: null,
  weightSnapshot: 1,
  points: 0,
  status: "pending_reason",
  outcome: null,
  faultDeadline: "2026-11-29T16:59:00.000Z",
  waiver: null,
  systemCause: null,
  block: {
    title: "Work",
    expectedAt: "2026-11-28T02:20:00.000Z",
    actualAt: "2026-11-28T02:26:00.000Z",
    spanSeconds: 360,
  },
  weekFirstDay: "2026-11-23",
  reasonText: null,
  evidenceKind: null,
  evidenceCount: 0,
  silentPoints: 1,
  ...over,
});
const awaiting = fault({});
const recorded = fault({
  id: ID(2),
  type: "late_start",
  occurredAt: "2026-11-24T02:12:00.000Z",
  status: "recorded",
  points: 1,
  reasonText: "ngủ quên",
  block: {
    title: "deep work",
    expectedAt: "2026-11-24T02:00:00.000Z",
    actualAt: "2026-11-24T02:12:00.000Z",
    spanSeconds: 720,
  },
});
const review = fault({
  id: ID(3),
  type: "no_face",
  occurredAt: "2026-11-26T02:41:00.000Z",
  status: "under_review",
  points: 1,
  reasonText: "sang phòng bên",
  evidenceCount: 1,
  block: {
    title: "Work",
    expectedAt: "2026-11-26T02:41:00.000Z",
    actualAt: "2026-11-26T02:50:00.000Z",
    spanSeconds: 540,
  },
});
const finalKept = fault({
  id: ID(4),
  type: "late_start",
  status: "final",
  outcome: "kept",
  points: 2,
  weightSnapshot: 2,
  weekFirstDay: "2026-11-02",
  block: null,
});

const summary: FaultSummary = {
  counts: { pending_reason: 1, recorded: 1, under_review: 1, final: 11 },
  total: 14,
  today: "2026-11-28",
  weekFirstDay: "2026-11-23",
  weekCountedPoints: 1,
  weekUnderReviewCount: 1,
  tierReached: null,
  scaleMax: 10,
  cleanWeekStreak: 2,
  reasonQuotaLeft: {} as FaultSummary["reasonQuotaLeft"],
};
const weeks: WeeklyPenalties = {
  paidTotalVnd: 100_000,
  weeks: [
    {
      weekId: "w1",
      firstDay: "2026-11-02",
      points: 4,
      tierPoints: 3,
      waivedCount: 0,
      issuedVnd: 50_000,
      status: "due",
      penaltyId: ID(9),
      transferCode: "MW-PH-C3W3-GT",
      dueDate: "2026-11-29T17:00:00.000Z",
      deductions: [{ categoryId: ID(20), categoryName: "Entertainment", amountVnd: 50_000 }],
      paidAt: null,
      matchedReceiptId: null,
    },
    {
      weekId: "w2",
      firstDay: "2026-10-19",
      points: 6,
      tierPoints: 6,
      waivedCount: 0,
      issuedVnd: 100_000,
      status: "paid",
      penaltyId: ID(8),
      transferCode: "X",
      dueDate: null,
      deductions: [{ categoryId: ID(21), categoryName: null, amountVnd: 100_000 }],
      paidAt: "2026-11-01T03:00:00.000Z",
      matchedReceiptId: ID(7),
    },
    {
      weekId: "w3",
      firstDay: "2026-10-12",
      points: 0,
      tierPoints: null,
      waivedCount: 1,
      issuedVnd: 0,
      status: "none",
      penaltyId: null,
      transferCode: null,
      dueDate: null,
      deductions: [],
      paidAt: null,
      matchedReceiptId: null,
    },
  ],
};
const overItem: OverLimitItem = {
  cycleId: ID(30),
  cycleSequence: 3,
  weekIndex: 2,
  weekFirstDay: "2026-10-19",
  weekLastDay: "2026-10-25",
  categoryId: ID(21),
  categoryName: "Eating out and coffee",
  shortCode: "AN",
  priority: "want",
  weeklyLimitVnd: 400_000,
  spentVnd: 550_000,
  excessVnd: 150_000,
  deductionVnd: 150_000,
  deductedFromWeekIndex: 3,
  deductedFromWeekFirstDay: "2026-10-26",
  penaltyDebt: false,
  receiptCount: 4,
};
const catalogue: EvidenceCatalogueRow[] = [
  {
    key: "late_start",
    faultType: "late_start",
    kinds: ["calendar", "message", "workplace_letter"],
    ruleKey: "rules.evidence_rule.late_start",
  },
  {
    key: "tab_away",
    faultType: "tab_away",
    kinds: ["work_app"],
    ruleKey: "rules.evidence_rule.tab_away",
  },
  {
    key: "no_face",
    faultType: "no_face",
    kinds: ["call_log"],
    ruleKey: "rules.evidence_rule.no_face",
  },
];
const contract: ContractStatus = {
  state: "signed",
  cycleId: ID(30),
  contractRequired: true,
  looseningLockedUntil: null,
  contractId: ID(31),
  signedAt: "2026-11-16T03:00:00.000Z",
  thresholds: [
    { points: 3, amountVnd: 50_000 },
    { points: 6, amountVnd: 100_000 },
    { points: 10, amountVnd: 200_000 },
  ],
  weeklyCapVnd: 200_000,
  penaltySavingsUnlock: { kind: "maturity_date", value: "2027-03-31" },
};
const rewards: RewardProgress = {
  streakDays: 20,
  wholeWeeks: 2,
  runningWeekCleanDays: 6,
  runningWeekFirstDay: "2026-11-23",
  nextUnlockDays: 28,
  amountVnd: 200_000,
  categoryId: ID(20),
  unlocked: [
    {
      weekId: "r1",
      unlockedAt: "2026-11-22T03:00:00.000Z",
      streakDays: 14,
      amountVnd: 200_000,
      categoryId: ID(20),
    },
  ],
};
const data: PenaltiesData = {
  summary,
  faults: [awaiting, recorded, review],
  weeks,
  due: {
    id: ID(9),
    source: "monitoring",
    amountVnd: 50_000,
    status: "due",
    dueDate: "2026-11-29T17:00:00.000Z",
    transferCode: "C",
    paymentTransactionId: null,
    auditRefs: [],
    contractId: null,
    weekFirstDay: "2026-11-02",
  },
  overLimit: [overItem],
  catalogue,
  contract,
  contractFailed: false,
  dueFailed: false,
  rewards,
  currentRules: {
    thresholds: [{ points: 6, amountVnd: 20_000 }],
    weeklyCapVnd: 500_000,
    unlock: { kind: "end_of_first_cycle_after_trial", value: "" },
  },
  categoryNames: { [ID(20)]: "Entertainment" },
  wantOrder: [ID(21), ID(20)].filter((id) => id === ID(20)),
  zone: ZONE,
  today: summary.today,
  maxFileMb: 10,
};

const t = (locale: "vi" | "en") => (key: string, params?: Record<string, string | number>) =>
  translate(locale, key, params);
const words = (locale: "vi" | "en", text: Parameters<typeof renderText>[1]) =>
  renderText(t(locale), text);
const ctx = { zone: ZONE, summary, today: summary.today };

describe("fault cards (acceptance 1)", () => {
  it("an awaiting fault shows the silent points, a late border flag and the answer action", () => {
    const card = faultCard(awaiting, ctx);
    expect(card.awaiting).toBe(true);
    expect(card.canAct).toBe(true);
    expect(words("en", card.points)).toBe("at most 1 points");
    expect(words("en", card.title)).toBe("Left the work tab for 6 minutes, today");
    expect(words("en", card.fact)).toBe("Fact: the work tab was not in front from 09:20 to 09:26");
    expect(words("en", card.week)).toBe("This week · 23 – 29/11");
    expect(words("en", card.action)).toBe("Answer and send evidence");
    expect(words("en", card.statusLine)).toContain("the full points are recorded: 1 points.");
  });

  it("a recorded fault names the reason, the points and the deadline; the action adds evidence", () => {
    const card = faultCard(recorded, ctx);
    expect(words("en", card.title)).toBe("Tuesday 24/11 deep work started 12 minutes late");
    expect(words("en", card.fact)).toBe(
      "Fact: the focus session started at 09:12 instead of 09:00",
    );
    expect(words("en", card.statusLine)).toBe(
      "Your reason: ngủ quên. Currently counting 1 points. You can add evidence until Sunday 29/11 23:59.",
    );
    expect(words("en", card.points)).toBe("1 point");
    expect(words("en", card.action)).toBe("Add a reason or evidence");
    expect(words("vi", card.title)).toBe("deep work thứ Ba 24/11 bắt đầu trễ 12 phút");
  });

  it("an under review fault counts for now 0 points and can still be added to", () => {
    const card = faultCard(review, ctx);
    expect(words("en", card.points)).toBe("0 points for now");
    expect(card.canAct).toBe(true);
    expect(card.awaiting).toBe(false);
    expect(words("en", card.action)).toBe("Add a reason or evidence");
    expect(words("en", card.statusLine)).toContain("Sent 1 evidence.");
    expect(words("en", card.title)).toBe(
      "Away from the desk for 9 minutes while monitored, Thursday 26/11",
    );
  });

  it("final outcomes read from the outcome, the points and the reason", () => {
    const line = (over: Partial<FaultEntry>) =>
      words("en", faultCard({ ...finalKept, ...over }, ctx).statusLine);
    expect(line({})).toBe("Kept 2 points: no reason, no evidence.");
    expect(line({ points: 1, reasonText: "honest" })).toBe(
      "Reduced to 1 point: honest reason, no evidence.",
    );
    expect(line({ outcome: "waived_system", points: 0 })).toBe(
      "Cancelled: a system fault, waived automatically.",
    );
    expect(
      words("en", faultCard({ ...finalKept, outcome: "waived_system", points: 3 }, ctx).points),
    ).toBe("0 points");
    expect(faultCard(finalKept, ctx).canAct).toBe(false);
  });

  it("is open by server facts: its deadline day has not passed, whatever the browser clock says", () => {
    const realNow = Date.now;
    Date.now = () => new Date("2031-01-01T00:00:00Z").getTime();
    try {
      expect(faultCard(awaiting, ctx).canAct).toBe(true);
      expect(words("en", faultCard(awaiting, ctx).title)).toContain("today");
    } finally {
      Date.now = realNow;
    }
    expect(
      faultCard(
        { ...recorded, weekFirstDay: "2026-11-16", faultDeadline: "2026-11-22T16:59:00.000Z" },
        ctx,
      ).canAct,
    ).toBe(false);
    expect(faultCard({ ...awaiting, status: "final", outcome: "kept" }, ctx).canAct).toBe(false);
    // Another server day: the same fault is dated, not "today".
    const later = { ...ctx, today: "2026-11-29" };
    expect(words("en", faultCard(awaiting, later).title)).toBe(
      "Left the work tab for 6 minutes, Saturday 28/11",
    );
    expect(words("vi", faultCard(recorded, ctx).statusLine)).toContain("Chủ nhật 29/11 23:59");
    expect(words("vi", faultCard(review, ctx).title)).toContain("thứ Năm 26/11");
  });

  it("names the evidence kind by fault type, falling back to the generic wording", () => {
    const rows = catalogueRows([
      {
        key: "late_start",
        faultType: "late_start",
        kinds: ["message", "calendar"],
        ruleKey: "rules.evidence_rule.late_start",
      },
      {
        key: "no_face",
        faultType: "no_face",
        kinds: ["message"],
        ruleKey: "rules.evidence_rule.no_face",
      },
    ]);
    expect(rows.map((r) => r.kinds.map((k) => words("vi", k)))).toEqual([
      ["Ảnh chụp tin nhắn công việc có giờ", "Ảnh chụp lịch họp hoặc lịch làm việc có giờ"],
      ["Ảnh chụp tin nhắn có giờ"],
    ]);
    expect(words("en", rows[0]!.kinds[0]!)).toBe("Screenshot of a work message with the time");
    expect(words("en", rows[1]!.kinds[0]!)).toBe("Screenshot of a message with the time");
  });

  it("a fault with no block shows the type and the date", () => {
    const plain = faultCard(finalKept, ctx);
    expect(words("en", plain.title)).toMatch(/^Focus session started late, /);
    expect(words("en", plain.week)).toBe("Week 02 – 08/11");
  });

  it("the answer form needs a reason, and a file when a kind is chosen", () => {
    expect(answerHint(emptyDraft()).key).toBe("budget.penalties.hint.need_reason");
    expect(canSendAnswer(emptyDraft("a reason"))).toBe(true);
    const withKind = { ...emptyDraft("r"), kind: "calendar" as const };
    expect(canSendAnswer(withKind)).toBe(false);
    expect(answerHint(withKind).key).toBe("budget.penalties.hint.need_file");
    const file = {
      id: "f",
      name: "a.png",
      mimeType: "image/png",
      dataBase64: "QQ==",
      refusalKey: null,
    };
    expect(answerHint({ ...withKind, files: [file] }).key).toBe("budget.penalties.hint.files_ok");
    expect(
      canSendAnswer({ ...withKind, files: [{ ...file, dataBase64: null, refusalKey: "x" }] }),
    ).toBe(false);
  });

  it("pre-checks the type and the size from the evidence.max_file_mb setting", () => {
    expect(precheckFile({ type: "image/png", size: 10 * 1024 * 1024 }, 10)).toBeNull();
    expect(precheckFile({ type: "image/png", size: 10 * 1024 * 1024 + 1 }, 10)).toBe(
      "budget.penalties.file.refused_size",
    );
    expect(precheckFile({ type: "text/plain", size: 1 }, 10)).toBe(
      "budget.penalties.file.refused_type",
    );
    expect(precheckFile({ type: "application/pdf", size: 3 * 1024 * 1024 }, 2)).toBe(
      "budget.penalties.file.refused_size",
    );
  });

  it("sends the reason and the evidence together in one request", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const doFetch = async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      return ok({ fault: review });
    };
    const file = {
      id: "f",
      name: "a.png",
      mimeType: "image/png",
      dataBase64: "QQ==",
      refusalKey: null,
    };
    const refused = {
      id: "g",
      name: "b.txt",
      mimeType: "text/plain",
      dataBase64: null,
      refusalKey: "x",
    };
    const res = await submitAnswer(
      ID(1),
      { reason: " late ", kind: "calendar", files: [file, refused] },
      doFetch,
    );
    expect(res).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        url: `/api/faults/${ID(1)}/answer`,
        body: {
          reasonText: "late",
          evidenceKind: "calendar",
          files: [{ name: "a.png", mimeType: "image/png", dataBase64: "QQ==" }],
        },
      },
    ]);
    calls.length = 0;
    await submitAnswer(ID(1), emptyDraft("only a reason"), doFetch);
    expect(calls[0]?.body).toEqual({ reasonText: "only a reason", evidenceKind: null, files: [] });
  });

  it("maps every refusal code to its own locale line", async () => {
    for (const code of [
      "reason_required",
      "fault_final",
      "fault_not_found",
      "evidence_missing",
      "evidence_kind_not_accepted",
      "evidence_bad_format",
      "evidence_too_large",
      "evidence_no_datetime",
      "evidence_storage_unavailable",
      "evidence_read_timeout",
      "evidence_too_many_files",
      "evidence_consent_required",
      "evidence_token_cap",
      "evidence_no_key",
      "evidence_reading_failed",
    ]) {
      const key = `budget.penalties.send.error.${code}`;
      expect(answerErrorKey(`rules.${code}`)).toBe(key);
      expect(en).toHaveProperty([key]);
      expect(vi).toHaveProperty([key]);
    }
    expect(answerErrorKey("weird")).toBe("budget.penalties.send.error.generic");
    const doFetch = async () =>
      json(422, { ok: false, error: { code: "rules.evidence_too_large", message: "x" } });
    const file = {
      id: "f",
      name: "a.png",
      mimeType: "image/png",
      dataBase64: "QQ==",
      refusalKey: null,
    };
    expect(
      await submitAnswer(ID(1), { reason: "r", kind: "calendar", files: [file] }, doFetch),
    ).toEqual({
      ok: false,
      errorKey: "budget.penalties.send.error.evidence_too_large",
    });
    expect(await submitAnswer(ID(1), emptyDraft("r"), async () => json(500, "boom"))).toEqual({
      ok: false,
      errorKey: "budget.penalties.send.error.generic",
    });
  });
});

describe("the action on a fault by state and deadline day", () => {
  // The fixture deadline is Sunday 29/11 23:59 local.
  const states = [
    ["pending_reason", true],
    ["recorded", true],
    ["under_review", true],
    ["final", false],
  ] as const;
  const days = [
    ["before the deadline day", "2026-11-28", true],
    ["on the deadline day", "2026-11-29", true],
    ["after the deadline day", "2026-11-30", false],
  ] as const;
  it.each(states.flatMap(([status, open]) => days.map((d) => [status, open, ...d] as const)))(
    "%s (open state: %s), %s",
    (status, open, _label, today, inTime) => {
      expect(faultCard({ ...review, status }, { ...ctx, today }).canAct).toBe(open && inTime);
    },
  );

  it("treats a deadline of Monday 00:00 local as closed on Monday", () => {
    const f = { ...review, faultDeadline: "2026-11-29T17:00:00.000Z" };
    expect(faultCard(f, { ...ctx, today: "2026-11-29" }).canAct).toBe(true);
    expect(faultCard(f, { ...ctx, today: "2026-11-30" }).canAct).toBe(false);
  });

  it("keeps a late Sunday fault open on Monday morning, in every open state", () => {
    const monday = {
      zone: ZONE,
      today: "2026-11-30",
      summary: { weekFirstDay: "2026-11-30" },
    };
    for (const status of ["pending_reason", "recorded", "under_review"] as const)
      expect(
        faultCard(
          {
            ...review,
            status,
            occurredAt: "2026-11-29T15:00:00.000Z",
            faultDeadline: "2026-11-30T03:00:00.000Z",
          },
          monday,
        ).canAct,
      ).toBe(true);
  });
});

describe("adding to a fault under review", () => {
  const png = {
    id: "f",
    name: "a.png",
    mimeType: "image/png",
    dataBase64: "QQ==",
    refusalKey: null,
  };

  it("has hints that match the state of the fault", () => {
    const reason = emptyDraft("r");
    const files = { reason: "r", kind: "call_log" as const, files: [png] };
    const hint = (d: typeof files | typeof reason, s: FaultEntry["status"]) => answerHint(d, s).key;
    for (const s of ["pending_reason", "recorded"] as const) {
      expect(hint(reason, s)).toBe("budget.penalties.hint.reason_only");
      expect(hint(files, s)).toBe("budget.penalties.hint.files_ok");
    }
    expect(words("en", answerHint(reason, "under_review"))).toBe(
      "Reason only: the fault stays “Under review”.",
    );
    expect(words("vi", answerHint(reason, "under_review"))).toBe(
      "Chỉ gửi lý do: lỗi vẫn ở “Đang xét”.",
    );
    expect(words("en", answerHint(files, "under_review"))).toBe(
      "1 valid files: they are added to the fault under review.",
    );
    expect(words("vi", answerHint(files, "under_review"))).toBe(
      "Có 1 tệp hợp lệ: gửi thêm vào lỗi đang xét.",
    );
    expect(hint(emptyDraft(), "under_review")).toBe("budget.penalties.hint.need_reason");
    expect(hint({ ...files, files: [] }, "under_review")).toBe("budget.penalties.hint.need_file");
  });

  it("prefills the reason from the fault and keeps it through the first edit", () => {
    const faults = [awaiting, recorded, review];
    expect(draftFor({}, faults, ID(3))).toEqual(emptyDraft("sang phòng bên"));
    expect(draftFor({}, faults, ID(2))).toEqual(emptyDraft("ngủ quên"));
    expect(draftFor({}, faults, ID(1))).toEqual(emptyDraft());
    const kind = patchDraft({}, faults, ID(3), { kind: "call_log" });
    expect(kind[ID(3)]).toEqual({ reason: "sang phòng bên", kind: "call_log", files: [] });
    const filed = patchDraft({}, faults, ID(3), { files: [png] });
    expect(filed[ID(3)]?.reason).toBe("sang phòng bên");
    const cleared = patchDraft({}, faults, ID(3), { reason: "" });
    expect(draftFor(cleared, faults, ID(3)).reason).toBe("");
  });

  it.each([
    ["a reason alone", emptyDraft("new reason"), { evidenceKind: null, files: [] }],
    [
      "a reason with files",
      { reason: "new reason", kind: "call_log" as const, files: [png] },
      {
        evidenceKind: "call_log",
        files: [{ name: "a.png", mimeType: "image/png", dataBase64: "QQ==" }],
      },
    ],
  ])("sends %s", async (_label, draft, body) => {
    const sent: unknown[] = [];
    const res = await submitAnswer(review.id, draft, async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return ok({ fault: review });
    });
    expect(res).toEqual({ ok: true });
    expect(sent).toEqual([{ reasonText: "new reason", ...body }]);
  });

  it.each(["fault_final", "evidence_too_many_files"])("keeps the form open on %s", async (code) => {
    let sentCount = 0;
    const errors: (string | null)[] = [];
    const sender = createAnswerSender({
      doFetch: async () => json(422, { ok: false, error: { code: `rules.${code}`, message: "x" } }),
      onState: () => {},
      onError: (_id, key) => errors.push(key),
      onSent: async () => {
        sentCount += 1;
      },
    });
    await sender.send(review.id, emptyDraft("r"));
    expect(sentCount).toBe(0);
    expect(errors.at(-1)).toBe(`budget.penalties.send.error.${code}`);
  });
});

describe("derived rows", () => {
  it("tiles take every figure from the routes", () => {
    const m = tiles(summary, data.due, weeks, ZONE);
    expect(m.waiting).toEqual({ count: 1, late: true });
    expect(words("en", m.points.value)).toBe("1 point");
    expect(words("en", m.points.note)).toBe("1 faults under review, not counted for now");
    expect(m.unpaid.value).toBe("50.000 ₫");
    expect(words("en", m.unpaid.note!)).toBe("week 02 – 08/11, due 30/11");
    expect(m.fund.value).toBe("100.000 ₫");
    expect(
      tiles({ ...summary, counts: { ...summary.counts, pending_reason: 0 } }, null, weeks, ZONE)
        .waiting.late,
    ).toBe(false);
    expect(filterCount(summary, "all")).toBe(14);
    expect(filterCount(summary, "final")).toBe(11);
    expect(words("en", weekCloseDay(summary))).toBe("Sunday");
  });

  it("penalty rows read newest week first, with the chip, the sub-line and the amount", () => {
    const rows = penaltyRows(weeks.weeks, data.categoryNames, ZONE);
    expect(rows.map((r) => words("en", r.title))).toEqual([
      "Week 02 – 08/11",
      "Week 19 – 25/10",
      "Week 12 – 18/10",
    ]);
    expect(rows[0]?.sub.map((s) => words("en", s)).join(" · ")).toBe(
      "4 points final, tier of 3 points reached · deducted from Entertainment · code MW-PH-C3W3-GT · due 30/11",
    );
    expect(rows[1]?.sub.map((s) => words("en", s)).join(" · ")).toBe(
      "6 points final, tier of 6 points reached · deducted from  · paid on 01/11, receipt matched",
    );
    expect(rows[2]?.sub.map((s) => words("en", s)).join(" · ")).toBe(
      "0 points after the system fault was waived · no penalty",
    );
    expect(rows.map((r) => [words("en", r.chip), r.tone, r.amount])).toEqual([
      ["Awaiting payment", "late", "50.000 ₫"],
      ["Paid", "ok", "100.000 ₫"],
      ["No penalty", "ok", "0 ₫"],
    ]);
  });

  it("over-limit, catalogue, rules and reward come from their routes", () => {
    const [over] = overLimitRows([overItem]);
    expect(words("en", over!.title)).toBe(
      "Eating out and coffee over by 150.000 ₫ · week 19 – 25/10",
    );
    expect(words("en", over!.sub)).toBe(
      "Limit 400.000 ₫, spent 550.000 ₫ in 4 receipts with code AN",
    );
    expect(words("en", over!.chip!)).toBe("Deducted in week 26/10 – 01/11");
    expect(over!.amount).toBe("−150.000 ₫");
    expect(words("vi", over!.title)).toBe("Eating out and coffee vượt 150.000 ₫ · tuần 19 – 25/10");
    expect(words("vi", over!.sub)).toBe(
      "Hạn mức 400.000 ₫, đã chi 550.000 ₫ qua 4 biên lai có mã AN",
    );
    expect(words("vi", over!.chip!)).toBe("Đã trừ vào tuần 26/10 – 01/11");
    expect(tiles(summary, null, weeks, ZONE).unpaid.note).toBeNull();
    expect(translate("vi", "budget.penalties.file.refused_size", { mb: 10 })).toBe(
      "Không hợp lệ: lớn hơn 10 MB",
    );
    const [row] = catalogueRows(catalogue);
    expect(words("en", row!.kinds[0]!)).toBe(
      "Screenshot of a meeting or work calendar with the time",
    );
    expect(row!.rule.key).toBe("budget.penalties.evidence_rule.late_start");
    const rules = ruleLines(contract, data.currentRules, [ID(20)], data.categoryNames, ZONE);
    expect(words("en", rules.chip)).toBe("Per the commitment signed 16/11");
    expect(rules.lines.map((l) => l.value.map((v) => words("en", v)).join(" · "))).toEqual([
      "3 points: 50.000 ₫ · 6 points: 100.000 ₫ · 10 points: 200.000 ₫",
      "200.000 ₫",
      "“Want” only: Entertainment",
      "On 31/03/2027",
    ]);
    const unsigned = ruleLines(
      { ...contract, state: "unsigned", contractId: null } as ContractStatus,
      data.currentRules,
      [],
      {},
      ZONE,
    );
    expect(words("en", unsigned.chip)).toBe("Not signed yet");
    expect(unsigned.tone).toBe("late");
    expect(unsigned.lines.map((l) => l.value.map((v) => words("en", v)).join(" · "))).toEqual([
      "6 points: 20.000 ₫",
      "500.000 ₫",
      "“Want” categories only",
      "At the end of the first cycle after the trial",
    ]);
    const reward = rewardModel(rewards, data.categoryNames, ZONE);
    expect(words("en", reward.sentence)).toBe(
      "Clean streak: 20 of 28 days. At 28 days you unlock another 200.000 ₫ for the Entertainment category.",
    );
    expect(reward.percent).toBe(71);
    expect(words("en", reward.unlocked[0]!.text)).toBe("Reward unlocked on 22/11 (14 clean days)");
  });
});

describe("signed rules that were never recorded", () => {
  const signed: ContractStatus = {
    cycleId: ID(30),
    contractRequired: false,
    looseningLockedUntil: null,
    state: "signed",
    contractId: ID(31),
    signedAt: "2026-11-16T02:00:00.000Z",
    thresholds: [{ points: 3, amountVnd: 50_000 }],
    weeklyCapVnd: 200_000,
    penaltySavingsUnlock: { kind: "goal", value: "5000000" },
  };
  const current = currentRules({});
  const rows = [
    {
      name: "a recorded summary, with the goal amount formatted",
      over: {},
      en: ["3 points: 50.000 ₫", "200.000 ₫", "When the goal is reached: 5.000.000 ₫"],
      vi: ["3 điểm: 50.000 ₫", "200.000 ₫", "Khi đạt mục tiêu: 5.000.000 ₫"],
    },
    {
      name: "a placeholder contract",
      over: {
        thresholds: [],
        weeklyCapVnd: 0,
        penaltySavingsUnlock: { kind: "goal" as const, value: "stub" },
      },
      en: ["Not recorded", "Not recorded", "Not recorded"],
      vi: ["Chưa được ghi lại", "Chưa được ghi lại", "Chưa được ghi lại"],
    },
    {
      name: "tiers and cap recorded but no unlock",
      over: { penaltySavingsUnlock: { kind: "goal" as const, value: "stub" } },
      en: ["3 points: 50.000 ₫", "200.000 ₫", "Not recorded"],
      vi: ["3 điểm: 50.000 ₫", "200.000 ₫", "Chưa được ghi lại"],
    },
    {
      name: "a recorded unlock date",
      over: { penaltySavingsUnlock: { kind: "maturity_date" as const, value: "2027-03-31" } },
      en: ["3 points: 50.000 ₫", "200.000 ₫", "On 31/03/2027"],
      vi: ["3 điểm: 50.000 ₫", "200.000 ₫", "Vào 31/03/2027"],
    },
  ];
  it.each(rows)("shows $name", ({ over, ...expected }) => {
    const { lines } = ruleLines({ ...signed, ...over }, current, [], {}, ZONE);
    for (const locale of ["en", "vi"] as const) {
      const shown = [lines[0]!, lines[1]!, lines[3]!].map((l) =>
        l.value.map((v) => renderText((k, p) => translate(locale, k, p), v)).join(" · "),
      );
      expect(shown).toEqual(expected[locale]);
    }
  });

  it("keeps an unsigned cycle's goal setting as the settings format it", () => {
    const values = { "contract.penalty_savings_unlock": { goalAmountVnd: 5_000_000 } };
    const { lines } = ruleLines(null, currentRules(values), [], {}, ZONE);
    expect(lines[3]!.value[0]!.params).toEqual({ value: "5.000.000 ₫" });
    expect(lines[3]!.value[0]!.key).toBe("budget.penalties.rules.unlock.goal");
  });
});

describe("fault order (L-12)", () => {
  it("lists steps pending_reason, recorded, under_review, final, newest first inside a step", () => {
    const f = (n: number, status: FaultEntry["status"], at: string) =>
      fault({ id: ID(n), status, occurredAt: at });
    const sorted = sortFaults([
      f(1, "final", "2026-11-28T00:00:00.000Z"),
      f(2, "under_review", "2026-11-20T00:00:00.000Z"),
      f(3, "recorded", "2026-11-10T00:00:00.000Z"),
      f(4, "recorded", "2026-11-12T00:00:00.000Z"),
      f(5, "pending_reason", "2026-11-01T00:00:00.000Z"),
      f(6, "final", "2026-11-29T00:00:00.000Z"),
    ]);
    expect(sorted.map((x) => x.id)).toEqual([ID(5), ID(4), ID(3), ID(2), ID(6), ID(1)]);
  });
});

describe("a reload after the day has changed", () => {
  // `awaiting` can be answered until Sunday 29/11 23:59 local.
  const reloadOn = async (today: string) => {
    const doFetch = async (url: string) =>
      url.startsWith("/api/faults/summary")
        ? ok({ ...summary, today })
        : ok({ faults: [awaiting], nextCursor: null });
    const reload = await reloadFaults({ status: "all", week: null }, doFetch);
    return withReload({ ...data, today: "2026-11-29" }, reload!);
  };
  const addOffered = (next: PenaltiesData) =>
    faultCard(next.faults[0]!, { zone: next.zone, summary: next.summary, today: next.today })
      .canAct;

  it("offers no add action once the deadline day has passed", async () => {
    const next = await reloadOn("2026-11-30");
    expect(next.today).toBe("2026-11-30");
    expect(addOffered(next)).toBe(false);
  });

  it("keeps the action while the deadline day still runs", async () => {
    expect(addOffered(await reloadOn("2026-11-29"))).toBe(true);
  });
});

describe("loading (acceptance 4)", () => {
  const routes: Record<string, unknown> = {
    "/api/faults/summary": summary,
    "/api/faults": { faults: [awaiting], nextCursor: null },
    "/api/penalties/weeks": weeks,
    "/api/penalties": { penalties: [data.due], suspendedTotalVnd: 0 },
    "/api/budget/over-limit": { items: [overItem] },
    "/api/faults/evidence-catalogue": { rows: catalogue },
    "/api/contracts/status": contract,
    "/api/rewards": rewards,
    "/api/budget/overview": { categories: [{ category: { id: ID(20), name: "Entertainment" } }] },
    "/api/settings": {
      values: {
        "calendar.time_zone": ZONE,
        "evidence.max_file_mb": 5,
        "penalty.want_deduction_order": [ID(20)],
      },
    },
  };
  const serve =
    (calls: string[], without: string[] = []) =>
    async (url: string) => {
      calls.push(url);
      const path = url.split("?")[0]!;
      return path in routes && !without.includes(path) ? ok(routes[path]) : json(500, {});
    };

  it("calls every route of the data map and reads the file limit from the settings", async () => {
    const calls: string[] = [];
    const res = await loadPenaltiesScreen({ status: "all", week: null }, serve(calls));
    expect(res.status).toBe("ready");
    expect(new Set(calls.map((c) => c.split("?")[0]))).toEqual(new Set(Object.keys(routes)));
    if (res.status === "ready") {
      expect(res.data.maxFileMb).toBe(5);
      expect(res.data.due?.amountVnd).toBe(50_000);
    }
  });

  it("takes today from the summary, even when the newest fault is from an earlier day", async () => {
    const old = { ...awaiting, occurredAt: "2026-11-10T03:00:00.000Z" };
    const doFetch = async (url: string) => {
      const path = url.split("?")[0]!;
      return path === "/api/faults" ? ok({ faults: [old], nextCursor: null }) : serve([])(url);
    };
    const res = await loadPenaltiesScreen({ status: "all", week: null }, doFetch);
    expect(res.status === "ready" && res.data.today).toBe(summary.today);
  });

  it("filters the list by state and week and follows the cursor", async () => {
    const calls: string[] = [];
    const pages = [
      { faults: [awaiting], nextCursor: "c1" },
      { faults: [recorded], nextCursor: null },
    ];
    const doFetch = async (url: string) => {
      calls.push(url);
      return ok(pages.shift());
    };
    const res = await loadFaultList({ status: "final", week: "2026-11-02" }, doFetch);
    expect(res).toEqual({ ok: true, faults: [awaiting, recorded] });
    expect(calls).toEqual([
      "/api/faults?limit=50&status=final&week=2026-11-02",
      "/api/faults?limit=50&status=final&week=2026-11-02&cursor=c1",
    ]);
  });

  it("tells a failed weeks route from a failed ledger route", async () => {
    const q = { status: "all", week: null } as const;
    const w = await loadPenaltiesScreen(q, serve([], ["/api/penalties/weeks"]));
    const l = await loadPenaltiesScreen(q, serve([], ["/api/penalties"]));
    expect(w.status === "ready" && [w.data.weeks, w.data.dueFailed]).toEqual([null, false]);
    expect(l.status === "ready" && [l.data.weeks !== null, l.data.dueFailed]).toEqual([true, true]);
  });

  it("errors only when the fault list or summary fails, keeps the other sections, is empty with nothing", async () => {
    const partial = await loadPenaltiesScreen(
      { status: "all", week: null },
      serve([], ["/api/rewards", "/api/contracts/status"]),
    );
    expect(
      partial.status === "ready" && [
        partial.data.rewards,
        partial.data.contract,
        partial.data.contractFailed,
      ],
    ).toEqual([null, null, true]);
    for (const route of [
      "/api/penalties/weeks",
      "/api/penalties",
      "/api/budget/over-limit",
      "/api/faults/evidence-catalogue",
    ]) {
      const alone = await loadPenaltiesScreen({ status: "all", week: null }, serve([], [route]));
      expect(alone.status).toBe("ready");
    }
    for (const route of ["/api/faults", "/api/faults/summary"])
      expect(
        (await loadPenaltiesScreen({ status: "all", week: null }, serve([], [route]))).status,
      ).toBe("error");
    const none: Record<string, unknown> = {
      ...routes,
      "/api/faults/summary": { ...summary, total: 0 },
      "/api/penalties/weeks": { ...weeks, weeks: [] },
      "/api/budget/over-limit": { items: [] },
    };
    const doFetch = async (url: string) => ok(none[url.split("?")[0]!]);
    expect((await loadPenaltiesScreen({ status: "all", week: null }, doFetch)).status).toBe(
      "empty",
    );
  });
});

describe("the view (acceptance 2)", () => {
  const props = (over: Partial<BudgetPenaltiesViewProps> = {}): BudgetPenaltiesViewProps => ({
    locale: "en",
    status: "ready",
    data,
    query: { status: "all", week: null },
    openId: null,
    drafts: {},
    busyId: null,
    errorKeys: {},
    consentAsk: null,
    onConsentAccept: () => {},
    onConsentLater: () => {},
    onRetry: () => {},
    onFilter: () => {},
    onWeek: () => {},
    onToggle: () => {},
    onReason: () => {},
    onKind: () => {},
    onFiles: () => {},
    onRemoveFile: () => {},
    onSend: () => {},
    ...over,
  });
  const html = (over?: Partial<BudgetPenaltiesViewProps>) =>
    renderToStaticMarkup(createElement(BudgetPenaltiesView, props(over)));

  it("draws the tiles, the faults, the weekly penalties, the over-limit list and the catalogue, and no appeal", () => {
    const out = html();
    for (const key of [
      "tiles.waiting.label",
      "steps.title",
      "faults.title",
      "weeks.title",
      "over.card_title",
      "catalogue.title",
      "rules.title",
      "reward.title",
    ])
      expect(out).toContain(en[`budget.penalties.${key}` as keyof typeof en]);
    expect(out).toContain("Fault list, scroll to see more");
    expect(out).toContain("Penalties by week, scroll to see more");
    expect(out).toContain("Times over a limit, scroll to see more");
    expect(out).toContain("Evidence by fault type, scroll to see more");
    expect(out).toContain("All · 14");
    expect(out).toContain("Final · 11");
    expect(out).not.toMatch(/appeal|waiver|Prototype/i);
    expect(out).toContain('href="/budget/sheet?tab=rules"');
    expect(out.match(/aria-expanded="false"/g)?.length).toBe(3);
  });

  it("opens one form with the kind chips, the hint and a disabled Send until it can be sent", () => {
    const open = html({ openId: ID(2), drafts: { [ID(2)]: emptyDraft() } });
    expect(open).toContain("Your reason");
    expect(open).toContain("Evidence type");
    expect(open).toContain("Send no evidence");
    expect(open).toContain('role="status"');
    expect(open).toContain("Enter a reason first.");
    expect(open).toMatch(/aria-disabled="true"[^>]*>Send</);
    const ready = html({
      openId: ID(2),
      drafts: {
        [ID(2)]: {
          reason: "x",
          kind: "calendar",
          files: [
            {
              id: "f",
              name: "b.pdf",
              mimeType: "application/pdf",
              dataBase64: null,
              refusalKey: "budget.penalties.file.refused_type",
            },
          ],
        },
      },
    });
    expect(ready).toContain("Attach images or files (JPG, PNG, PDF, at most 10 MB)");
    expect(ready).toContain("Not valid: only JPG, PNG or PDF");
    expect(ready).toContain(">Remove<");
    const sendable = html({
      openId: ID(2),
      drafts: { [ID(2)]: { reason: "x", kind: null, files: [] } },
      errorKeys: { [ID(2)]: "budget.penalties.send.error.fault_final" },
    });
    expect(sendable).toMatch(/<button type="button" class="budget-primary">Send</);
    expect(sendable).toContain('role="alert"');
  });

  it("draws the under review card with the action, and without it after the deadline", () => {
    const one = { ...data, faults: [review] };
    const closed = html({ data: one });
    expect(closed).toMatch(
      /<button type="button" class="budget-primary budget-pen-act" aria-expanded="false">Add a reason or evidence</,
    );
    expect(closed).toContain("0 points for now");
    expect(closed).toContain("budget-pen-state-under_review");
    expect(closed).not.toContain("data-awaiting");
    for (const over of [
      { data: { ...one, today: "2026-11-30" } },
      { data: { ...data, faults: [{ ...finalKept }] } },
    ]) {
      const out = html({ ...over, openId: ID(3) });
      expect(out).not.toContain("Add a reason or evidence");
      expect(out).not.toContain("budget-pen-form");
    }
  });

  it("opens the under review form with the reason, No evidence and its own texts", () => {
    const out = html({ openId: ID(3) });
    expect(out).toContain('value="sang phòng bên"');
    expect(out).toMatch(/aria-pressed="true">Send no evidence</);
    expect(out).toContain("More evidence (optional)");
    expect(out).not.toContain("with evidence the fault goes to review");
    expect(out).toContain("Reason only: the fault stays “Under review”.");
    expect(out).toMatch(/<button type="button" class="budget-primary">Send</);
    expect(out).toContain(">Close<");
    const vn = html({ openId: ID(3), locale: "vi" });
    expect(vn).toContain("Bằng chứng bổ sung (không bắt buộc)");
  });

  it("prefills the recorded form too and keeps the other states' texts", () => {
    const out = html({ openId: ID(2) });
    expect(out).toContain('value="ngủ quên"');
    expect(out).toContain("with evidence the fault goes to review");
    expect(out).toContain("the fault moves to “Recorded”");
  });

  const filed = {
    reason: "x",
    kind: "calendar" as const,
    files: [
      {
        id: "f",
        name: "b.png",
        mimeType: "image/png",
        dataBase64: "aGVsbG8=",
        refusalKey: null,
      },
    ],
  };
  const asking = { openId: ID(2), drafts: { [ID(2)]: filed } };

  it("shows the consent panel in place of Send and Close", () => {
    const out = html({ ...asking, consentAsk: { faultId: ID(2), errorKey: null } });
    expect(out).toContain('role="group" aria-labelledby=');
    expect(out).toContain(en["privacy.consent.evidence"]);
    expect(out).toContain(en["privacy.consent.evidence.help"]);
    expect(out).toContain(">Allow and send<");
    expect(out).toContain(">Not now<");
    expect(out).not.toContain(">Send</button>");
    expect(out).not.toContain(">Close</button>");
    expect(out.match(/budget-primary budget-pen-consent-accept/g)?.length).toBe(1);
    expect(out.indexOf('role="status"')).toBeLessThan(out.indexOf("budget-pen-consent"));
  });

  it("shows the grant error in the panel as an alert, in Vietnamese too", () => {
    const out = html({
      ...asking,
      locale: "vi",
      consentAsk: { faultId: ID(2), errorKey: "budget.penalties.consent.outdated" },
    });
    expect(out).toContain('role="alert"');
    expect(out).toContain(vi["budget.penalties.consent.outdated"]);
    expect(out).toContain(">Cho phép và gửi<");
  });

  it("never shows the panel on another fault's card", () => {
    const out = html({ ...asking, consentAsk: { faultId: ID(1), errorKey: null } });
    expect(out).not.toContain("budget-pen-consent");
    expect(out).toContain(">Send</button>");
  });

  it("shows the loading, empty and error states and an empty filter line", () => {
    expect(html({ status: "loading", data: null })).toContain(en["budget.penalties.loading"]);
    expect(html({ status: "empty", data: null })).toContain(en["budget.penalties.empty"]);
    const err = html({ status: "error", data: null });
    expect(err).toContain(en["budget.penalties.error"]);
    expect(err).toContain(en["budget.penalties.retry"]);
    expect(html({ data: { ...data, faults: [] } })).toContain("No faults in this state.");
  });

  it("uses the canvas wording in English", () => {
    const k = (x: string) => en[`budget.penalties.${x}` as keyof typeof en];
    expect(k("form.reason_placeholder")).toBe("Example: an unexpected meeting that day");
    expect(k("form.evidence_heading")).toBe(
      "Evidence (optional; with evidence the fault goes to review)",
    );
    expect(k("form.kind_none")).toBe("Send no evidence");
    expect(k("hint.need_file")).toContain("“Send no evidence”");
    expect(k("form.file_label")).toBe("Attach images or files (JPG, PNG, PDF, at most {mb} MB)");
    expect(k("kind.work_app")).toBe(
      "Screenshot of the work application that was open, with the time",
    );
    expect(k("kind.original_photo")).toBe(
      "The original photo taken before the deadline but sent late",
    );
    expect(k("kind.medical_note")).toBe("A medical note (PDF)");
    expect(k("kind.ticket")).toBe("An early train, bus or flight ticket (image or PDF)");
    expect(k("kind.night_schedule")).toBe("Screenshot of a night work schedule with the time");
    expect(k("evidence_rule.tab_away")).toMatch(/^The time on the image must fall/);
    expect(k("status.final.waived_system")).toBe(
      "Cancelled: a system fault, waived automatically.",
    );
    expect(k("catalogue.list_label")).toBe("Evidence by fault type, scroll to see more");
  });

  it("shows an error in a tile whose route failed, never 0 ₫", () => {
    const m = tiles(summary, null, null, ZONE, true);
    expect(m.unpaid.value).toBeNull();
    expect(m.fund.value).toBeNull();
    expect(tiles(summary, null, weeks, ZONE).unpaid.value).toBe("0 ₫");
    const out = html({ data: { ...data, weeks: null, due: null, dueFailed: true } });
    expect(out).not.toContain('budget-pen-tile-value">0 ₫');
    expect(out).not.toContain('budget-pen-tile-value">100.000 ₫');
    expect(
      out.match(new RegExp(en["budget.penalties.section_error"]!, "g"))?.length,
    ).toBeGreaterThanOrEqual(3);
  });

  it("keeps a card with a Try again line when its route failed alone", () => {
    const out = html({
      data: {
        ...data,
        weeks: null,
        overLimit: null,
        catalogue: null,
        contractFailed: true,
        rewards: null,
      },
    });
    for (const title of [
      "Penalties by week",
      "Over a category limit",
      "Penalty rules in force",
      ">Reward<",
    ])
      expect(out).toContain(title);
    expect(out.match(/>Try again</g)?.length).toBe(5);
  });

  it("keeps the rules card with a late chip when unsigned, and draws the empty section lines", () => {
    const out = html({
      data: {
        ...data,
        contract: null,
        weeks: { ...weeks, weeks: [] },
        overLimit: [],
      },
    });
    expect(out).toContain("Not signed yet");
    expect(out).toContain('budget-pen-chip-late">Not signed yet');
    expect(out).toContain("No week has closed with a penalty yet.");
    expect(out).toContain("No category went over its limit.");
    expect(out).not.toContain(">Try again<");
  });

  it("uses the suspended and penalty-debt chip texts", () => {
    expect(en["budget.penalties.chip.suspended"]).toBe("Suspended during the trial");
    const [row] = overLimitRows([
      { ...overItem, penaltyDebt: true, deductedFromWeekFirstDay: null },
    ]);
    expect(words("en", row!.chip!)).toBe("Recorded as penalty debt");
    expect(row!.tone).toBe("late");
  });
});

describe("locale files", () => {
  it("vi and en hold the same budget.penalties keys, none empty", () => {
    const keys = (c: Record<string, string>) =>
      Object.keys(c)
        .filter((k) => k.startsWith("budget.penalties."))
        .sort();
    expect(keys(vi)).toEqual(keys(en));
    expect(keys(en).length).toBeGreaterThan(100);
    for (const k of keys(en)) expect(vi[k as keyof typeof vi]).not.toBe("");
  });
});
