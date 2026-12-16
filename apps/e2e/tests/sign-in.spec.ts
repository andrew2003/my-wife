import { expect, test, type Page } from "@playwright/test";
import { text } from "../support/locale";

/**
 * Sign-in with the fake provider of the dev runner (ADR 0044). These tests start signed out,
 * so they use the plain Playwright `test`.
 */
const gmailButton = (page: Page) => page.getByRole("link", { name: text("signin.google") });

test("an address that is not on the allowlist is refused in plain words", async ({ page }) => {
  await page.goto("/budget");
  await expect(page).toHaveURL(/\/login$/);

  // Start the flow to get the binding cookie and state, then answer as another Google account.
  const start = await page.request.get("/api/auth/google", { maxRedirects: 0 });
  expect(start.status()).toBe(302);
  const authorize = new URL(start.headers()["location"]!, page.url());
  const callback = new URLSearchParams({
    code: "fake:outsider@example.test",
    state: authorize.searchParams.get("state")!,
  });

  await page.goto(`/api/auth/google/callback?${callback}`);
  await expect(page).toHaveURL(/\/login\?error=identity\.not_allowed$/);
  await expect(
    page.getByRole("alert").filter({ hasText: text("signin.error.not_allowed") }),
  ).toBeVisible();
  await expect(gmailButton(page)).toBeVisible();
});

test("an active account signing in again skips first-time setup", async ({ page, context }) => {
  const visited: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) visited.push(new URL(frame.url()).pathname);
  });

  for (const attempt of ["first", "second"]) {
    await test.step(`${attempt} sign-in lands on Home`, async () => {
      await context.clearCookies();
      await page.goto("/login");
      await gmailButton(page).click();
      await expect(page).toHaveURL((url) => url.pathname === "/");
      // Home copies the profile language into a cookie after it renders. Wait for that write,
      // or it can land after clearCookies() and put the next /login in another language.
      await expect
        .poll(async () => (await context.cookies()).some((c) => c.name === "mw_locale"))
        .toBe(true);
    });
  }
  expect(visited).not.toContain("/onboarding");
});
