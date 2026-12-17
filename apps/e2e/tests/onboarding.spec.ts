import { readFileSync } from "node:fs";
import { DEMO_LOGIN_URL } from "../support/env";
import { text } from "../support/locale";
import { expect, test } from "@playwright/test";

const VI = JSON.parse(
  readFileSync(new URL("../../web/locales/vi.json", import.meta.url), "utf8"),
) as Record<string, string>;

/**
 * Scenario 1: an account that has not finished setup signs in, picks its language, skips the
 * tour, answers step 2, and signs the contract of the generated draft. Step 4 has no screen yet
 * (issue 667). The dev runner seeds the account in Vietnamese (#905).
 */
test("onboarding: language, tour, schedule and budget form, contract", async ({ page }) => {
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

  await test.step("signing the commitment contract opens Home", async () => {
    await stepButton(5).click();
    const contract = page.getByRole("region", { name: text("contract.title") });
    await expect(contract).toBeVisible({ timeout: 30_000 });
    const sign = contract.getByRole("button", { name: text("contract.sign") });
    await expect(sign).toBeDisabled();
    await contract.getByLabel(text("contract.agree")).check();
    await sign.click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(text("home.title"));
  });
});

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
        page.getByRole("heading", { level: 2, name: text("onboarding.step.4") }),
      ).toBeVisible();
    });
  });
});
