import type { BankMailSetting } from "@my-wife/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { SetupMailView, type SetupMailViewProps } from "../components/setup-mail-view";
import { initialDrafts, newDraft, OTHER_BANK, type BankAccountView } from "../lib/onboarding-mail";

const catalogs = { vi, en } as unknown as Record<"vi" | "en", Record<string, string>>;
const escaped = (text: string) => renderToStaticMarkup(createElement("i", null, text)).slice(3, -4);
const noop = () => {};

const drafts = initialDrafts([], "");
const base: SetupMailViewProps = {
  locale: "vi",
  email: "bank-mail@example.test",
  done: { commit: false, accounts: false, forwarding: false, test: false },
  drafts,
  current: drafts[0]!.key,
  settings: [],
  address: "u-7f3k9@in.mywife.example",
  forwardingSent: false,
  code: null,
  alerts: {},
  pending: {},
  onCommit: noop,
  onPick: noop,
  onAdd: noop,
  onChange: noop,
  onFieldDone: noop,
  onCopy: noop,
  onForwardSent: noop,
  onForwardConfirm: noop,
  onTest: noop,
};
const view = (props: Partial<SetupMailViewProps> = {}) =>
  renderToStaticMarkup(createElement(SetupMailView, { ...base, ...props }));

function inOrder(html: string, texts: string[]) {
  let from = 0;
  for (const text of texts) {
    const at = html.indexOf(text, from);
    expect(at, `"${text}" after position ${from}`).toBeGreaterThanOrEqual(0);
    from = at + text.length;
  }
}
const buttons = (html: string) =>
  [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map((m) => ({
    attrs: m[1]!,
    text: m[2]!.replace(/<[^>]*>/g, ""),
  }));

const account = (over: Partial<BankAccountView>): BankAccountView => ({
  id: "a1",
  name: "Penalty",
  code: "TP",
  kind: "penalty_savings",
  bankBin: "970436",
  holderName: "NGUYEN VAN MAU",
  mailSender: "alerts@bank.example.test",
  mailSubjectKeyword: "Balance change",
  emailNotificationsConfirmed: false,
  accountNumberMasked: "******1111",
  fundingCode: "MW-F-C1-TP",
  ...over,
});
const saved = initialDrafts(
  [
    account({}),
    account({
      id: "a2",
      kind: "spending",
      code: "CT",
      accountNumberMasked: "******2222",
      fundingCode: "MW-F-C1-CT",
    }),
  ],
  "",
);
const read = (id: string, over: Partial<BankMailSetting> = {}): BankMailSetting => ({
  bankAccountId: id,
  bankBin: "970436",
  senderKey: "bank",
  senderAddress: "alerts@bank.example.test",
  bankAccountHint: "1111",
  expectMail: true,
  testState: "read",
  dkimVerified: true,
  testReadMemo: "MW-F-C1-CT made-up test transfer",
  ...over,
});

describe.each(["vi", "en"] as const)("setup step 4 (%s)", (locale) => {
  const t = (key: string) => {
    expect(catalogs[locale], key).toHaveProperty([key]);
    return escaped(catalogs[locale][key]!);
  };
  const render = (props: Partial<SetupMailViewProps> = {}) => view({ locale, ...props });
  const button = (html: string, key: string) => buttons(html).find((b) => b.text === t(key));

  it("draws the intro and the four tasks in the order of the artboard", () => {
    inOrder(render(), [
      t("onboarding.mail.title"),
      t("onboarding.mail.intro"),
      t("onboarding.mail.commit.title"),
      "<strong>bank-mail@example.test</strong>",
      t("onboarding.mail.commit.press"),
      t("onboarding.mail.commit.consent"),
      t("onboarding.mail.accounts.title"),
      t("onboarding.mail.accounts.help"),
      t("onboarding.mail.accounts.add"),
      t("onboarding.mail.accounts.status.fieldMissing"),
      t("onboarding.mail.accounts.bank"),
      "Vietcombank",
      "MSB",
      t("onboarding.mail.accounts.otherBank"),
      t("onboarding.mail.accounts.kind"),
      t("onboarding.mail.accounts.shared"),
      t("onboarding.mail.accounts.name"),
      t("onboarding.mail.accounts.code"),
      t("onboarding.mail.accounts.number"),
      t("onboarding.mail.accounts.holder"),
      t("onboarding.mail.accounts.sender"),
      t("onboarding.mail.accounts.subject"),
      t("onboarding.mail.accounts.memo"),
      t("onboarding.mail.forward.title"),
      t("onboarding.mail.forward.address"),
      "u-7f3k9@in.mywife.example",
      t("onboarding.connect.copy"),
      t("onboarding.mail.forward.help"),
      "<ol",
      ...[1, 2, 3, 4, 5].map((n) => t(`onboarding.mail.forward.step${n}`)),
      t("onboarding.mail.forward.sent"),
      t("onboarding.mail.test.title"),
      t("onboarding.mail.test.text"),
      t("onboarding.mail.test.action"),
      t("onboarding.mail.test.note"),
    ]);
  });

  it("presses the commitment once it is recorded", () => {
    expect(button(render(), "onboarding.mail.commit.press")!.attrs).toContain(
      'aria-pressed="false"',
    );
    const html = render({ done: { ...base.done, commit: true } });
    expect(button(html, "onboarding.mail.commit.done")!.attrs).toContain('aria-pressed="true"');
    expect(html.match(/data-done="true"/g)).toHaveLength(1);
  });

  it("labels the tabs with kind and completeness", () => {
    const labels = buttons(render({ drafts: [saved[0]!, newDraft("d9", "spending")] })).map(
      (b) => b.text,
    );
    const tab = (n: number, kind: string, state: string) =>
      t("onboarding.mail.accounts.tab")
        .replace("{n}", String(n))
        .replace("{kind}", t(`onboarding.mail.kind.${kind}`))
        .replace("{state}", t(`onboarding.mail.accounts.${state}`));
    expect(labels).toContain(tab(1, "penalty_savings", "complete"));
    expect(labels).toContain(tab(2, "spending", "missing"));
  });

  it("shows a saved account with its masked number and code, read-only", () => {
    const html = render({ drafts: saved, current: "a1" });
    expect(html).toContain('placeholder="******1111"');
    expect(html).toMatch(/<input[^>]*readOnly=""[^>]*value="MW-F-C1-TP"/i);
    expect(html).not.toContain("9990001111");
  });

  it("offers the account types in the order of the artboard", () => {
    const select = render().match(/<select name="kind"[^>]*>(.*?)<\/select>/)![1]!;
    expect([...select.matchAll(/value="(\w+)"/g)].map((m) => m[1])).toEqual([
      "spending",
      "savings",
      "penalty_savings",
    ]);
  });

  it("asks for the bank name of another bank and refuses it", () => {
    const other = [{ ...drafts[0]!, bank: OTHER_BANK }, drafts[1]!];
    const html = render({ drafts: other });
    expect(html).toContain(t("onboarding.mail.accounts.bankName"));
    expect(html).toContain('role="alert"');
    expect(html).toContain(t("onboarding.mail.alert.otherBank"));
    expect(render()).not.toContain(t("onboarding.mail.accounts.bankName"));
  });

  it("marks the field of an alert", () => {
    const html = render({
      alerts: {
        accounts: {
          [drafts[0]!.key]: { key: "onboarding.mail.alert.unknownSender", field: "sender" },
        },
      },
    });
    expect(html).toContain(t("onboarding.mail.alert.unknownSender"));
    const invalid = [...html.matchAll(/<input[^>]*aria-invalid="true"[^>]*>/g)];
    expect(invalid).toHaveLength(1);
    expect(invalid[0]![0]).toContain('name="sender"');
  });

  it("shows the Gmail code only after the address is said to be added", () => {
    const start = render({ code: "482913771" });
    expect(start).not.toContain("482 913 771");
    expect(button(start, "onboarding.mail.forward.sent")).toBeDefined();
    expect(button(start, "onboarding.mail.forward.confirm")).toBeUndefined();
    const waiting = render({ forwardingSent: true });
    expect(waiting).toContain(t("onboarding.mail.forward.waiting"));
    expect(button(waiting, "onboarding.mail.forward.sent")).toBeUndefined();
    const html = render({ forwardingSent: true, code: "482913771" });
    expect(html).toContain(t("onboarding.mail.forward.code").replace("{code}", "482 913 771"));
    expect(button(html, "onboarding.mail.forward.confirm")).toBeDefined();
    const done = render({
      forwardingSent: true,
      code: "482913771",
      done: { ...base.done, forwarding: true },
    });
    expect(done).not.toContain("482 913 771");
    expect(button(done, "onboarding.mail.forward.sent")).toBeUndefined();
  });

  it("enables the test once tasks 2 and 3 are done", () => {
    expect(button(render(), "onboarding.mail.test.action")!.attrs).toContain("disabled");
    const html = render({
      drafts: saved,
      current: "a1",
      done: { ...base.done, accounts: true, forwarding: true },
    });
    expect(button(html, "onboarding.mail.test.action")!.attrs).not.toContain("disabled");
    expect(html).not.toContain(t("onboarding.mail.test.note"));
  });

  it("shows waiting and failed accounts with their hint", () => {
    const html = render({
      drafts: saved,
      current: "a1",
      settings: [
        read("a1", { testState: "waiting" }),
        read("a2", { testState: "failed", testHint: "check_forwarding_filter" }),
      ],
    });
    inOrder(html, [
      t("onboarding.mail.test.waiting"),
      t("onboarding.mail.test.failed"),
      t("onboarding.mail.test.hint.check_forwarding_filter"),
    ]);
    expect(html).not.toContain(t("onboarding.mail.result.title"));
  });

  const result = (memo: string | undefined) =>
    render({
      drafts: saved,
      current: "a1",
      done: { commit: true, accounts: true, forwarding: true, test: true },
      settings: [read("a1", { testReadMemo: memo }), read("a2")],
    });
  const row = (last4: string, memo: string) =>
    t("onboarding.mail.result.row").replace("{last4}", last4).replace("{memo}", memo);

  it("shows the result box when every account was read, with the whole memo as plain text", () => {
    const html = result("<img src=x> made-up test transfer");
    inOrder(html, [
      t("onboarding.mail.result.title"),
      "Vietcombank",
      row("1111", "&lt;img src=x&gt; made-up test transfer"),
      row("2222", "MW-F-C1-CT made-up test transfer"),
      t("onboarding.mail.result.dkim"),
      t("onboarding.mail.result.valid"),
      t("onboarding.mail.result.saved"),
      t("onboarding.mail.result.savedValue"),
    ]);
    expect(html).not.toContain("<img");
    expect(button(html, "onboarding.mail.test.action")).toBeUndefined();
  });

  it("shows no empty quotes for a test mail without a memo", () => {
    const html = result(undefined);
    const noMemo = t("onboarding.mail.result.rowNoMemo").replace("{last4}", "1111");
    expect(html).toContain(`<span>${noMemo}</span>`);
    expect(html).not.toContain("“”");
  });
});

describe("artboard wording", () => {
  it("keeps the English of the artboard and the approved Vietnamese consent line", () => {
    expect(en["onboarding.mail.commit.done"]).toBe("You have committed");
    expect(en["onboarding.mail.accounts.missing"]).toBe("incomplete");
    expect(en["onboarding.sign.agreed"]).toBe("You have read and agreed");
    expect(vi["onboarding.mail.commit.consent"]).toBe(
      "Bấm cam kết nghĩa là bạn đồng ý để trợ lý nhận email ngân hàng được chuyển tiếp và đọc thông tin giao dịch.",
    );
  });
});
