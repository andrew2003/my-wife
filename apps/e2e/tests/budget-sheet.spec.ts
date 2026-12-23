import { readFileSync } from "node:fs";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { DEMO_LOGIN_URL } from "../support/env";

/**
 * The budget sheet and its transfer list (#700): the plan is edited, checked, signed and the
 * listed transfers are paid by made-up bank mails through the real ingest webhook.
 *
 * Two demo accounts are needed. Only the next cycle is signed on the sheet, and its money does not
 * move the running overview (Q-CB); the account at setup step 5 is the one whose overview changes
 * when its transfers arrive.
 */
const VI = JSON.parse(
  readFileSync(new URL("../../web/locales/vi.json", import.meta.url), "utf8"),
) as Record<string, string>;
/** Both demo accounts speak Vietnamese. */
function vi(key: string, params: Record<string, string> = {}): string {
  const value = VI[key];
  if (value === undefined) throw new Error(`Missing locale key: ${key}`);
  return Object.entries(params).reduce((out, [k, v]) => out.replace(`{${k}}`, v), value);
}

/** The stand-in that plays the bank; made-up addresses of the demo accounts. */
const DEMO_BOTS_URL = "http://127.0.0.1:4101";
const DEMO_EMAIL = "demo@example.test";
const COMMITMENT_EMAIL = "commitment@example.test";
/** Added to one category, then to the cycle total. */
const RAISE_VND = 500_000;

/** As the web app writes an amount. */
const formatVnd = (vnd: number) => `${String(vnd).replace(/\B(?=(\d{3})+(?!\d))/g, ".")} ₫`;
const digits = (text: string) => Number(text.replace(/\D/g, ""));

test.use({ timezoneId: "Asia/Ho_Chi_Minh" });

const transferRows = (page: Page) => page.locator(".bsheet-transfer");

/** What the list asks the user to send, read from the screen as the user reads it. */
async function readTransfer(row: Locator) {
  const amountVnd = digits(await row.locator(".bsheet-transfer-amount").innerText());
  const memoPrefix = vi("budget.sheet.transfers.code", { code: "" });
  const memo = (await row.locator(".bsheet-memo").innerText()).replace(memoPrefix, "").trim();
  const account = (await row.locator(".bsheet-muted").innerText()).match(/\d{4}(?!.*\d{4})/)?.[0];
  if (!account) throw new Error("the transfer row shows no account number");
  return { amountVnd, memo, account };
}

/** Every row waits, with a QR code that carries its amount and memo. Then each one is paid. */
async function payTransferList(
  page: Page,
  request: APIRequestContext,
  email: string,
  count: number,
) {
  const rows = transferRows(page);
  await expect(rows).toHaveCount(count);
  const paid: Awaited<ReturnType<typeof readTransfer>>[] = [];
  for (let i = 0; i < count; i += 1) {
    const row = rows.nth(i);
    await expect(row.locator(".bsheet-chipstate")).toHaveText(
      vi("budget.sheet.transfers.chip.waiting"),
    );
    const transfer = await readTransfer(row);
    expect(transfer.amountVnd).toBeGreaterThan(0);
    const qrAlt = await row.locator(".bsheet-qr").getAttribute("alt");
    expect(qrAlt).toContain(transfer.memo);
    expect(qrAlt).toContain(formatVnd(transfer.amountVnd));
    paid.push(transfer);
  }
  for (const { amountVnd, memo, account } of paid) {
    const query = new URLSearchParams({ email, account, amount: String(amountVnd), memo });
    const res = await request.get(`${DEMO_BOTS_URL}/bank/transfer?${query}`);
    expect(await res.json()).toEqual({ delivered: 1 });
  }
  return paid;
}

/**
 * The receipts are read in the background and the list does not refresh by itself (#661), so the
 * page is reloaded until every row shows its receipt.
 */
async function expectAllConfirmed(page: Page, count: number) {
  await expect(async () => {
    await page.reload();
    await expect(
      transferRows(page)
        .locator(".bsheet-chipstate")
        .filter({ hasText: vi("budget.sheet.transfers.chip.funded") }),
    ).toHaveCount(count);
  }).toPass({ timeout: 30_000 });
  await expect(page.getByText(vi("budget.sheet.transfers.pill.funded"))).toBeVisible();
}

test("budget sheet: the next cycle is edited, checked, signed and its transfers are confirmed", async ({
  page,
  request,
}) => {
  await page.goto(`${DEMO_LOGIN_URL}/demo-login`);
  await expect(page).toHaveURL(/127\.0\.0\.1/);

  const hero = page.locator(".budget-hero");
  const checks = page.locator(".bsheet-checks");
  const total = page.getByLabel(vi("budget.sheet.cycle_panel.total"));
  const sign = page.getByRole("button", { name: vi("budget.sheet.sign.button"), exact: true });
  const tab = (name: string) => page.getByRole("tab", { name: vi(`budget.sheet.tab.${name}`) });

  let runningCycle = "";
  let oldTotalVnd = 0;

  await test.step("the sheet of the next cycle opens with every check matching", async () => {
    await page.goto("/budget");
    await expect(hero).toBeVisible();
    runningCycle = await hero.innerText();
    await page.goto("/budget/sheet");
    const nextCycle = vi("budget.sheet.cycle.next", { range: "" }).trim();
    await page.getByRole("button", { name: nextCycle }).click();
    await expect(checks).toHaveAttribute("data-ok", "true");
    oldTotalVnd = Number(await total.inputValue());
    expect(oldTotalVnd).toBeGreaterThan(0);
  });

  await test.step("raising the cycle total is reported and blocks the signature", async () => {
    await total.fill(String(oldTotalVnd + RAISE_VND));
    await total.press("Enter");
    await expect(page.locator(".bsheet-hero-total")).toHaveText(formatVnd(oldTotalVnd + RAISE_VND));
    await expect(checks).toHaveAttribute("data-ok", "false");
    await expect(checks).toContainText(
      vi("budget.plan_check.categories_sum_mismatch", { amount: formatVnd(RAISE_VND) }),
    );
    await expect(sign).toBeDisabled();
  });

  // A category is capped at what the total leaves, so the total is raised first.
  await test.step("giving the rest to a category makes every check match again", async () => {
    await tab("categories").click();
    const food = page.locator(".bsheet-tr").filter({ has: page.locator('input[value="AU"]') });
    await food.getByRole("button", { name: vi("budget.sheet.edit"), exact: true }).click();
    const amount = food.getByLabel(vi("budget.sheet.column.amount_label"), { exact: true });
    await amount.fill(String(Number(await amount.inputValue()) + RAISE_VND));
    await amount.press("Enter");
    await expect(checks).toHaveAttribute("data-ok", "true");
    await expect(sign).toBeEnabled();
    await food.getByRole("button", { name: vi("budget.sheet.lock"), exact: true }).click();
  });

  await test.step("signing locks the plan and builds the transfer list", async () => {
    await sign.click();
    await expect(page).toHaveURL(/\/budget\/sheet\?tab=transfers&cycle=next$/);
    await expect(page.getByText(vi("budget.sheet.sign.note.signed"))).toBeVisible();
    await tab("cycle").click();
    await expect(total).toBeDisabled();
    await tab("transfers").click();
  });

  await test.step("paying the list confirms every transfer by its receipt", async () => {
    // Two spending accounts hold the categories; the penalty savings account is asked for nothing.
    const paid = await payTransferList(page, request, DEMO_EMAIL, 2);
    expect(paid.reduce((sum, t) => sum + t.amountVnd, 0)).toBe(oldTotalVnd + RAISE_VND);
    await expectAllConfirmed(page, 2);
  });

  await test.step("money for the next cycle leaves the running overview as it was", async () => {
    await page.goto("/budget");
    await expect(hero).toHaveText(runningCycle, { useInnerText: true });
  });
});

test("budget sheet: paying the signed transfer list starts the cycle on the overview", async ({
  page,
  request,
}) => {
  await page.goto(`${DEMO_LOGIN_URL}/demo-login/commitment`);
  await expect(page).toHaveURL(/\/onboarding$/);

  await test.step("the commitment is signed at setup step 5", async () => {
    await page.getByRole("button", { name: vi("onboarding.sign.agree"), exact: true }).click();
    await page.getByRole("button", { name: vi("onboarding.sign.action"), exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === "/");
  });

  await test.step("the overview has no running cycle while the money is awaited", async () => {
    await page.goto("/budget");
    await expect(page.getByText(vi("budget.overview.empty"))).toBeVisible();
  });

  let fundedVnd = 0;
  await test.step("paying the list confirms the transfer by its receipt", async () => {
    await page.goto("/budget/sheet?tab=transfers&cycle=current");
    const paid = await payTransferList(page, request, COMMITMENT_EMAIL, 1);
    fundedVnd = paid.reduce((sum, t) => sum + t.amountVnd, 0);
    await expectAllConfirmed(page, 1);
  });

  await test.step("the overview shows the funded cycle", async () => {
    await page.goto("/budget");
    await expect(page.getByText(vi("budget.overview.empty"))).toHaveCount(0);
    await expect(page.locator(".budget-hero-total")).toHaveText(formatVnd(fundedVnd));
  });
});
