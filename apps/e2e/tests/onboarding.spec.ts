import { readFileSync } from "node:fs";
import { DEMO_LOGIN_URL } from "../support/env";
import { text } from "../support/locale";
import { expect, test } from "@playwright/test";

const VI = JSON.parse(
  readFileSync(new URL("../../web/locales/vi.json", import.meta.url), "utf8"),
) as Record<string, string>;

/**
 * Scenario 1: an account that has not finished setup signs in, picks its language, skips the
 * tour, answers step 2, and signs the contract of the generated draft. Steps 3 and 4 have no
 * screen yet (issues 666 and 667). The dev runner seeds the account in Vietnamese (#905).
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
    await expect(page.getByText(text("onboarding.comingSoon"))).toBeVisible();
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
