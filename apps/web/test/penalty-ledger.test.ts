import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { PenaltyLedgerView } from "../components/penalty-ledger-view";
import { NAV_ITEMS } from "../lib/nav";
import { canAppeal, loadLedger, loadPenaltyAccount, submitAppeal } from "../lib/penalty-ledger";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const entry = (over: Record<string, unknown>) => ({
  id: "11111111-1111-4111-8111-111111111111",
  source: "overspend",
  amountVnd: 150_000,
  status: "due",
  dueDate: "2026-11-30T17:30:00.000Z",
  transferCode: "MW-P-1",
  paymentTransactionId: null,
  auditRefs: [],
  contractId: null,
  ...over,
});
const P1 = "11111111-1111-4111-8111-111111111111";
const penalties = [
  entry({}),
  entry({
    id: "22222222-2222-4222-8222-222222222222",
    status: "suspended",
    amountVnd: 70_000,
    dueDate: null,
  }),
  entry({ id: "33333333-3333-4333-8333-333333333333", status: "paid", amountVnd: 20_000 }),
];

const render = (props: Record<string, unknown>) =>
  renderToStaticMarkup(
    createElement(PenaltyLedgerView, {
      locale: "en",
      status: "ready",
      penalties,
      timeZone: "Asia/Ho_Chi_Minh",
      appealingId: null,
      appealState: "idle",
      onAppeal: () => {},
      onCancelAppeal: () => {},
      onSubmitAppeal: () => {},
      onRefresh: () => {},
      ...props,
    } as never),
  );

describe("penalty ledger", () => {
  it("lists statuses and amounts with an appeal action (acceptance)", () => {
    const html = render({});
    expect(html).toContain("150,000");
    expect(html).toContain("70,000");
    expect(html).toContain(en["penalty.status.due"]);
    expect(html).toContain(en["penalty.status.suspended"]);
    expect(html).toContain(en["penalty.status.paid"]);
    // Appeal action on the due and suspended entries, not on the paid one.
    expect(html.split(`>${en["penalty.appeal.action"]}<`).length - 1).toBe(2);
  });

  it("shows the due date in the user's time zone", () => {
    // 17:30 UTC on 30 Nov is already 1 Dec in Ho Chi Minh City.
    expect(render({})).toContain("Dec 1, 2026");
  });

  it("shows where to pay a due penalty", () => {
    const html = render({ account: { name: "Penalty bank", code: "TCB" } });
    // Only the due entry, not the suspended or the paid one.
    expect(html.split("Penalty bank (TCB)").length - 1).toBe(1);
    expect(html.split(en["penalty.instructions"]).length - 1).toBe(1);
    expect(html).toContain("MW-P-1");
  });

  it("keeps the instruction when the account is unknown", () => {
    const html = render({ account: null });
    expect(html).toContain(en["penalty.instructions"]);
    expect(html).not.toContain(en["penalty.account"]);
  });

  it("shows no payment instruction when nothing is due", () => {
    const html = render({
      penalties: [penalties[2]],
      account: { name: "Penalty bank", code: "TCB" },
    });
    expect(html).not.toContain(en["penalty.instructions"]);
    expect(html).not.toContain("Penalty bank");
  });

  it("has empty, loading and error states", () => {
    expect(render({ status: "empty", penalties: [] })).toContain(en["penalty.empty"]);
    expect(render({ status: "loading" })).toContain(en["penalty.loading"]);
    expect(render({ status: "error" })).toContain(en["penalty.error"]);
  });

  it("renders Vietnamese from the locale file", () => {
    const html = render({ locale: "vi" });
    expect(html).toContain(vi["penalty.status.due"]);
    expect(html).not.toContain(en["penalty.status.due"]);
  });

  it("shows the appeal form for the chosen entry", () => {
    expect(render({ appealingId: P1 })).toContain(en["penalty.appeal.submit"]);
    expect(render({})).not.toContain(en["penalty.appeal.submit"]);
  });

  it("has locale keys in both languages and a nav entry", () => {
    for (const k of Object.keys(en).filter((key) => key.startsWith("penalty."))) {
      expect(vi).toHaveProperty([k]);
    }
    expect(NAV_ITEMS.some((i) => i.href === "/budget?tab=penalties")).toBe(true);
  });
});

describe("canAppeal", () => {
  it("allows due and suspended only", () => {
    expect(canAppeal("due")).toBe(true);
    expect(canAppeal("suspended")).toBe(true);
    expect(canAppeal("paid")).toBe(false);
  });
});

describe("loadLedger", () => {
  it("reads penalties, empty and error", async () => {
    const ok = async () => json(200, { ok: true, data: { penalties, suspendedTotalVnd: 70_000 } });
    const res = await loadLedger(ok as never);
    expect(res.status === "ready" && res.penalties).toHaveLength(3);
    const none = async () => json(200, { ok: true, data: { penalties: [], suspendedTotalVnd: 0 } });
    expect((await loadLedger(none as never)).status).toBe("empty");
    expect((await loadLedger((async () => json(500, {})) as never)).status).toBe("error");
  });
});

describe("submitAppeal", () => {
  it("posts the reason and reports success or failure", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const appeal = {
      id: "44444444-4444-4444-8444-444444444444",
      subjectKind: "fault",
      subjectId: P1,
      status: "open",
      reasonText: "I was present",
      openedAt: "2026-11-27T00:00:00.000Z",
      windowEndsAt: "2026-11-29T00:00:00.000Z",
      hasEvidenceFrame: false,
    };
    const f = async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      return json(200, { ok: true, data: { appeal } });
    };
    const overspend = { id: P1, source: "overspend" as const };
    expect(await submitAppeal(overspend, "I was present", f as never)).toBe(true);
    expect(calls[0]).toEqual({
      url: "/api/appeals",
      body: {
        subjectKind: "classification",
        subjectId: P1,
        penaltyId: P1,
        reasonText: "I was present",
      },
    });
    await submitAppeal({ id: P1, source: "routine" }, "late photo", f as never);
    expect(calls[1]?.body).toMatchObject({ subjectKind: "wake_photo_grade", penaltyId: P1 });
    expect(await submitAppeal(overspend, "  ", f as never)).toBe(false);
    expect(calls).toHaveLength(2);
    expect(await submitAppeal(overspend, "x", (async () => json(500, {})) as never)).toBe(false);
  });
});

describe("loadPenaltyAccount", () => {
  const account = (kind: string, name: string, code: string) => ({
    id: name,
    name,
    code,
    bankBin: "970400",
    accountNumberMasked: "******0101",
    holderName: "NGUYEN VAN MAU",
    mailSender: "alerts@bank.example",
    mailSubjectKeyword: "Balance change",
    kind,
    emailNotificationsConfirmed: true,
  });
  const overview = {
    cycle: {
      id: "c1",
      sequence: 1,
      weeks: 4,
      firstDay: "2026-11-16",
      state: "running",
      openedAt: "2026-11-16T00:00:00.000Z",
      closedAt: null,
      commitmentId: "k1",
    },
    weekIndex: 1,
    cycleTotalVnd: 0,
    weekLimitVnd: 0,
    weekSpentVnd: 0,
    cycleSpentVnd: 0,
    cycleRemainingVnd: 0,
    todaySpentVnd: 0,
    todayInVnd: 0,
    weekInVnd: 0,
    cycleInVnd: 10_000_000,
    bankAccounts: [
      account("spending", "Daily bank", "VCB"),
      account("penalty_savings", "Penalty bank", "TCB"),
    ],
    categories: [],
    transactions: [],
    anomalies: [],
  };

  it("reads the penalty_savings account of the overview", async () => {
    const res = await loadPenaltyAccount((async (url: string) => {
      expect(url).toBe("/api/budget/overview");
      return json(200, { ok: true, data: overview });
    }) as never);
    expect(res).toEqual({ name: "Penalty bank", code: "TCB" });
  });

  it("is null when the overview cannot be read", async () => {
    expect(await loadPenaltyAccount((async () => json(500, {})) as never)).toBeNull();
  });
});
