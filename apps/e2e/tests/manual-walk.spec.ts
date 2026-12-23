import { readFileSync } from "node:fs";
import { text } from "../support/locale";
import { test as base } from "@playwright/test";
import { DEMO_LOGIN_URL } from "../support/env";
import { expect, walkTest } from "../support/signed-in";

/**
 * Final verification (#544): the manual part of docs/acceptance-guide.md, walked through by
 * the browser on the fresh demo. Chat reminders, the real camera and the week close stay with
 * the automated scenarios, as the guide says. Set MASCOT_ART_DIR to a private art directory to
 * check that the art is served to a signed-in user only; the art steps are left out without it.
 */
const VI = JSON.parse(
  readFileSync(new URL("../../web/locales/vi.json", import.meta.url), "utf8"),
) as Record<string, string>;
/** Text of the demo account, which speaks Vietnamese. */
const vi = (key: string): string => VI[key] ?? text(key);
const ART_DIR = process.env.MASCOT_ART_DIR?.trim();

async function opens(page: import("@playwright/test").Page, path: string, heading: string) {
  const res = await page.goto(path);
  expect(res?.status(), path).toBeLessThan(400);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading);
  await expect(page.locator('[role="alert"]:not(#__next-route-announcer__)')).toHaveCount(0);
}

// Setup itself is walked by onboarding.spec.ts: the demo onboarding account is consumed once.
walkTest("manual guide, scenario 1: an active account never sees setup again", async ({ page }) => {
  await page.goto("/onboarding");
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text("home.title"));
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

base(
  "manual guide, scenarios 2 to 4 and the art directory on the demo account",
  async ({ page, request }) => {
    await page.goto(`${DEMO_LOGIN_URL}/demo-login`);
    await expect(page).toHaveURL(/127\.0\.0\.1/);

    await base.step("2: the money screens open without an error", async () => {
      await opens(page, "/budget", vi("budget.title"));
      // The transfer list is a tab of the budget sheet; the old address leads there.
      await opens(page, "/budget/funding", vi("budget.sheet.title"));
      await expect(page).toHaveURL(/\/budget\/sheet\?tab=transfers&cycle=current$/);
      await opens(page, "/inbox", vi("inbox.title"));
      // Unusual transactions are a tab of the budget screen; the old address leads there.
      await opens(page, "/anomalies", vi("budget.title"));
      await expect(page).toHaveURL(/\/budget\?tab=unusual$/);
      await expect(page.getByRole("tab", { selected: true })).toContainText(
        vi("budget.overview.tabs.unusual"),
      );
      await opens(page, "/budget?tab=debts", vi("budget.title"));
      for (const path of ["/penalties", "/cycle-close"]) {
        const res = await page.goto(path);
        expect(res?.status(), path).toBeLessThan(400);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      }
    });

    await base.step("3: the time screens open without an error", async () => {
      await opens(page, "/schedule?tab=today", vi("schedule.title"));
      // The focus screen moved to /schedule/focus; the old address leads there.
      await opens(page, "/monitor", vi("focus.title"));
      await expect(page).toHaveURL(/\/schedule\/focus$/);
      for (const path of ["/schedule", "/schedule/calendar", "/schedule?tab=review", "/faults"]) {
        const res = await page.goto(path);
        expect(res?.status(), path).toBeLessThan(400);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      }
    });

    await base.step("4: the routines screen opens without an error", async () => {
      await opens(page, "/routines", vi("routines.title"));
    });

    if (ART_DIR) {
      await base.step("art: served to a signed-in user, refused without a session", async () => {
        const own = await page.request.get("/art/whale-chan-avatar?size=small");
        expect(own.status()).toBe(200);
        expect(own.headers()["content-type"]).toMatch(/^image\//);
        expect(own.headers()["cache-control"]).toBeTruthy();
        const anonymous = await request.get("/art/whale-chan-avatar?size=small");
        expect(anonymous.status()).toBeGreaterThanOrEqual(400);
        const traversal = await page.request.get("/art/..%2F..%2Fetc%2Fpasswd?size=small");
        expect([400, 404]).toContain(traversal.status());
        await page.goto("/credits");
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(vi("nav.credits"));
      });
    }
  },
);
