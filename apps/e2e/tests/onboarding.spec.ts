import { readFileSync } from "node:fs";
import { DEMO_LOGIN_URL } from "../support/env";
import { text } from "../support/locale";
import { expect, test, type Page } from "@playwright/test";

const VI = JSON.parse(
  readFileSync(new URL("../../web/locales/vi.json", import.meta.url), "utf8"),
) as Record<string, string>;

/**
 * Scenario 1: an account that has not finished setup signs in, picks its language, skips the
 * tour, answers step 2, and is refused at the commitment while steps 3 and 4 are open. The last
 * scenario below completes step 4 and signs. The dev runner seeds the account in Vietnamese (#905).
 */
test("onboarding: language, tour, schedule and budget form, early signature", async ({ page }) => {
  const next = () => page.getByRole("button", { name: text("onboarding.continue"), exact: true });
  const stepButton = (n: 1 | 2 | 5) =>
    page
      .getByRole("navigation", { name: text("onboarding.steps.label") })
      .getByRole("button", { name: text(`onboarding.step.${n}`) });

  await test.step("the account is kept on setup, which has no app navigation", async () => {
    await page.goto(`${DEMO_LOGIN_URL}/demo-login/onboarding`);
    await expect(page).toHaveURL(/\/onboarding$/);
    await page.goto("/budget");
    await expect(page).toHaveURL(/\/onboarding$/);
    // The account still speaks Vietnamese here.
    await expect(page.getByRole("navigation", { name: VI["nav.label"]! })).toHaveCount(0);
  });

  await test.step("picking English switches the whole screen at once", async () => {
    const saved = page.waitForResponse(
      (res) => res.url().includes("/api/profile/locale") && res.request().method() === "PUT",
    );
    await page.getByRole("button", { name: text("onboarding.lang.en"), exact: true }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: text("onboarding.title") }),
    ).toBeVisible();
    expect((await saved).ok()).toBe(true);
    await page.reload();
    await expect(stepButton(1)).toHaveAttribute("aria-current", "step");
    await expect(
      page.getByRole("button", { name: text("onboarding.lang.en"), exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  await test.step("the tour can be skipped", async () => {
    await expect(page.getByText(text("onboarding.tour.title"))).toBeVisible();
    await page.getByRole("button", { name: text("onboarding.skip") }).click();
    await expect(stepButton(2)).toHaveAttribute("aria-current", "step");
  });

  await test.step("step 2 takes some answers and leaves the rest to the templates", async () => {
    await page.getByLabel(text("onboarding.qa.wake")).fill("06:30");
    await page.getByLabel(text("onboarding.qa.sleep")).fill("22:30");
    await page.getByLabel(text("onboarding.qa.cycleTotal")).fill("9000000");
    await page.getByLabel(text("onboarding.qa.cycleWeeks")).fill("4");
    await next().click();
    await expect(
      page.getByRole("heading", { level: 2, name: text("onboarding.connect.title") }),
    ).toBeVisible();
  });

  await test.step("the answers are kept when the user goes back", async () => {
    await page.getByRole("button", { name: text("onboarding.back") }).click();
    await expect(page.getByLabel(text("onboarding.qa.wake"))).toHaveValue("06:30");
    await expect(page.getByLabel(text("onboarding.qa.cycleTotal"))).toHaveValue("9.000.000");
  });

  await test.step("a budget draft and a timetable are generated from them", async () => {
    await expect
      .poll(async () => (await page.request.get("/api/budget/sample-cycle")).status(), {
        timeout: 30_000,
      })
      .toBe(200);
    const draft = (await (await page.request.get("/api/budget/sample-cycle")).json()) as {
      data: { cycle: { weeks: number }; categories: unknown[] };
    };
    expect(draft.data.cycle.weeks).toBe(4);
    expect(draft.data.categories.length).toBeGreaterThan(0);
    await expect
      .poll(
        async () => {
          const res = await page.request.get("/api/timetable-rows");
          const body = (await res.json()) as { data?: { rows: { start: string }[] } };
          return body.data?.rows.map((row) => row.start) ?? [];
        },
        { timeout: 30_000 },
      )
      .toContain("06:30");
  });

  await test.step("signing with steps 3 and 4 open names them and keeps the account", async () => {
    await stepButton(5).click();
    await signCommitment(page);
    const refusal = page.getByRole("alert").filter({
      hasText: text("onboarding.sign.error.incomplete").split("{items}")[0]!,
    });
    await expect(refusal).toBeVisible({ timeout: 30_000 });
    for (const item of [
      "connect_channel",
      "llm_key",
      "receipt_email_commitment",
      "bank_accounts",
      "forwarding_confirmation",
      "mail_forwarding",
    ]) {
      await expect(refusal).toContainText(text(`onboarding.sign.missing.${item}`));
    }
    await expect(page).toHaveURL(/\/onboarding$/);
    await page.goto("/budget");
    await expect(page).toHaveURL(/\/onboarding$/);
  });
});

/** Ticks the five commitment lines of step 5; the signature is offered only after that. */
async function signCommitment(page: Page) {
  await expect(
    page.getByRole("heading", { level: 2, name: text("onboarding.sign.title") }),
  ).toBeVisible({ timeout: 30_000 });
  for (const n of [1, 2, 3, 4, 5]) {
    await expect(page.getByText(text(`onboarding.sign.term${n}`))).toBeVisible();
  }
  const sign = page.getByRole("button", { name: text("onboarding.sign.action"), exact: true });
  await expect(sign).toHaveCount(0);
  await page.getByRole("button", { name: text("onboarding.sign.agree"), exact: true }).click();
  await expect(
    page.getByRole("button", { name: text("onboarding.sign.agreed"), exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await sign.click();
}

/** The made-up values of the demo seed (README, "To see first-time setup"). */
const DEMO_KEY = "sk-ant-demo-made-up-key";
const DEMO_BOT_TOKEN = "1000000001:demo-made-up-bot-token";
const DEMO_BOT_USERNAME = "my_wife_demo_bot";
/** The stand-in that plays the user's part in Telegram. */
const DEMO_BOTS_URL = "http://127.0.0.1:4101";

test.describe("onboarding step 3", () => {
  // "Vietnam · UTC+7" is then preselected, as drawn.
  test.use({ timezoneId: "Asia/Ho_Chi_Minh" });

  test("onboarding: connections with real checks", async ({ page }) => {
    const t = (key: string) => text(`onboarding.connect.${key}`);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const next = () => button(text("onboarding.continue"));

    await test.step("the second demo account opens at step 3", async () => {
      await page.goto(`${DEMO_LOGIN_URL}/demo-login/connections`);
      await expect(page).toHaveURL(/\/onboarding$/);
      const saved = await page.request.put("/api/profile/locale", { data: { locale: "en" } });
      expect(saved.ok()).toBe(true);
      await page.reload();
      await expect(page.getByRole("heading", { level: 2, name: t("title") })).toBeVisible();
      await expect(next()).toHaveCount(0);
    });

    await test.step("a refused key is named and keeps Continue hidden", async () => {
      await page.getByLabel(t("key.label")).fill("sk-ant-made-up-wrong");
      await button(t("key.action")).click();
      await expect(
        page.getByRole("alert").filter({ hasText: t("error.ai.key_refused") }),
      ).toBeVisible();
      await expect(next()).toHaveCount(0);
    });

    await test.step("the right key passes its test call", async () => {
      await page.getByLabel(t("key.label")).fill(DEMO_KEY);
      await button(t("key.action")).click();
      const result = t("key.result")
        .replace("{provider}", t("key.provider.anthropic"))
        .replace("{count}", "4");
      await expect(page.getByText(result)).toBeVisible();
    });

    await test.step("the Telegram bot is linked with the code it sends", async () => {
      await page.getByLabel(t("chat.telegram.tokenLabel")).fill(DEMO_BOT_TOKEN);
      await page.getByLabel(t("chat.telegram.usernameLabel")).fill(DEMO_BOT_USERNAME);
      await button(t("chat.action")).click();
      await expect(page.getByText(t("chat.telegram.stage2"))).toBeVisible();
      const started = await page.request.get(`${DEMO_BOTS_URL}/telegram/start`);
      const { replies } = (await started.json()) as { replies: string[] };
      const code = /\d{6}/.exec(replies.at(-1) ?? "")?.[0];
      expect(code).toBeDefined();
      await page.getByLabel(t("chat.code")).fill(code!);
      await button(t("chat.confirm")).click();
      await expect(page.getByText(t("chat.result"))).toBeVisible();
    });

    await test.step("the time zone is confirmed", async () => {
      await button(t("tz.action")).click();
      await expect(page.getByText(t("tz.result"))).toBeVisible();
    });

    await test.step("a preview frame from the fake camera records the camera", async () => {
      await button(t("perm.action")).click();
      await expect(page.getByLabel(t("perm.preview"))).toBeVisible();
      await expect(next()).toBeVisible({ timeout: 30_000 });
    });

    await test.step("Continue opens step 4", async () => {
      await next().click();
      await expect(
        page.getByRole("heading", { level: 2, name: text("onboarding.mail.title") }),
      ).toBeVisible();
    });
  });
});

/** The made-up bank values of step 4 (README, "To see first-time setup"). */
const DEMO_FORWARDING_ADDRESS = "u-7f3k9@in.mywife.example";
const DEMO_CONFIRMATION_CODE = "482 913 771";
const DEMO_BANK_SENDER = "alerts@bank.example.test";
const DEMO_BANK_BIN = "970436";
const DEMO_ACCOUNTS = [
  { kind: "penalty_savings", name: "Demo penalty", code: "PS", number: "9990001111" },
  { kind: "spending", name: "Demo spending", code: "SP", number: "9990002222" },
] as const;

test("onboarding: bank mail, consent, commitment signature", async ({ page }) => {
  // Two account saves and the wait for two test mails.
  test.setTimeout(90_000);
  const t = (key: string) => text(`onboarding.mail.${key}`);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const next = () => button(text("onboarding.continue"));
  const task = (key: string) =>
    page.locator(".setup-task").filter({ has: page.getByText(t(`${key}.title`), { exact: true }) });

  await test.step("the third demo account opens at step 4", async () => {
    await page.goto(`${DEMO_LOGIN_URL}/demo-login/bank-mail`);
    await expect(page).toHaveURL(/\/onboarding$/);
    const saved = await page.request.put("/api/profile/locale", { data: { locale: "en" } });
    expect(saved.ok()).toBe(true);
    await page.reload();
    await expect(page.getByRole("heading", { level: 2, name: t("title") })).toBeVisible();
    await expect(next()).toHaveCount(0);
  });

  await test.step("committing the receipt email records the consent", async () => {
    await button(t("commit.press")).click();
    await expect(button(t("commit.done"))).toHaveAttribute("aria-pressed", "true");
    await expect(task("commit")).toHaveAttribute("data-done", "true");
    await expect(next()).toHaveCount(0);
  });

  await test.step("a penalty savings and a spending account are declared", async () => {
    const tabs = page.getByRole("group", { name: t("accounts.tabs") });
    for (const [i, account] of DEMO_ACCOUNTS.entries()) {
      await tabs
        .getByRole("button", { name: t("accounts.tab").split("{n}")[0] + String(i + 1) })
        .click();
      await expect(page.locator('select[name="kind"]')).toHaveValue(account.kind);
      await page.locator('select[name="bank"]').selectOption(DEMO_BANK_BIN);
      const values = {
        name: account.name,
        code: account.code,
        number: account.number,
        holder: "NGUYEN VAN MAU",
        sender: DEMO_BANK_SENDER,
        subject: "Balance change",
      };
      for (const [field, value] of Object.entries(values)) {
        await page.locator(`input[name="${field}"]`).fill(value);
      }
      // Leaving the last field saves the account, then its mail settings.
      const stored = page.waitForResponse(
        (res) =>
          res.url().includes("/api/ingest/bank-mail-settings/") && res.request().method() === "PUT",
      );
      await page.locator('input[name="subject"]').blur();
      expect((await stored).ok()).toBe(true);
    }
    await expect(page.getByText(t("accounts.status.complete"))).toBeVisible();
    await expect(task("accounts")).toHaveAttribute("data-done", "true");
    await expect(next()).toHaveCount(0);
  });

  await test.step("the Gmail forwarding is confirmed with the code that arrived", async () => {
    await expect(page.getByText(DEMO_FORWARDING_ADDRESS)).toBeVisible();
    await expect(button(t("forward.confirm"))).toHaveCount(0);
    await button(t("forward.sent")).click();
    await expect(
      page.getByText(t("forward.code").replace("{code}", DEMO_CONFIRMATION_CODE)),
    ).toBeVisible();
    await button(t("forward.confirm")).click();
    await expect(task("forward")).toHaveAttribute("data-done", "true");
    await expect(next()).toHaveCount(0);
  });

  await test.step("the test mail of each account is read", async () => {
    await button(t("test.action")).click();
    await expect(page.locator('.setup-test-state[data-state="waiting"]')).toHaveCount(2);
    const sent = await page.request.get(`${DEMO_BOTS_URL}/bank/test-receipt`);
    expect(await sent.json()).toEqual({ delivered: 2 });
    await expect(page.getByText(t("result.title"))).toBeVisible({ timeout: 30_000 });
    for (const { number } of DEMO_ACCOUNTS) {
      await expect(page.getByText(`•••• ${number.slice(-4)} · `)).toBeVisible();
    }
    await expect(page.getByText(t("result.valid"), { exact: true })).toBeVisible();
    await expect(task("test")).toHaveAttribute("data-done", "true");
  });

  await test.step("signing the commitment opens Home and ends setup", async () => {
    await next().click();
    await signCommitment(page);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(text("home.title"));
    await page.goto("/onboarding");
    await expect(page).toHaveURL(/\/$/);
  });
});
