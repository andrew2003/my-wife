import { readFileSync } from "node:fs";
import { DEMO_LOGIN_URL } from "../support/env";
import { text } from "../support/locale";
import { expect, test, type Page } from "@playwright/test";

const VI = JSON.parse(
  readFileSync(new URL("../../web/locales/vi.json", import.meta.url), "utf8"),
) as Record<string, string>;

/** A made-up address that the demo seed does not know. */
const EMAIL = "scenario-user@example.test";
/** The made-up values of the demo stand-ins (README, "To see first-time setup"). */
const DEMO_KEY = "sk-ant-demo-made-up-key";
const DEMO_BOT_TOKEN = "1000000001:demo-made-up-bot-token";
const DEMO_BOT_USERNAME = "my_wife_demo_bot";
/** The stand-in that plays the user's part in Telegram and at the bank. */
const DEMO_BOTS_URL = "http://127.0.0.1:4101";
const DEMO_CONFIRMATION_CODE = "482 913 771";
const DEMO_BANK_SENDER = "alerts@bank.example.test";
const DEMO_BANK_BIN = "970436";
const DEMO_ACCOUNTS = [
  { kind: "penalty_savings", name: "Demo penalty", code: "PS", number: "9990001111" },
  { kind: "spending", name: "Demo spending", code: "SP", number: "9990002222" },
] as const;
/** The required items a new account still has to complete (spec 40 section 7). */
const REQUIRED_ITEMS = [
  "connect_channel",
  "llm_key",
  "time_zone",
  "notifications_camera_install",
  "receipt_email_commitment",
  "bank_accounts",
  "forwarding_confirmation",
  "mail_forwarding",
];

// "Vietnam · UTC+7" is then preselected, as drawn.
test.use({ timezoneId: "Asia/Ho_Chi_Minh" });

/**
 * Scenario 1: an address that is not listed is refused; once the admin lists it, the same Google
 * account signs in, walks first-time setup with a real check behind every required item and
 * becomes active (spec 40 sections 1, 7 and 9).
 */
test("onboarding: a listed user completes first-time setup with real checks", async ({
  page,
  browser,
}) => {
  // Five setup steps, two account saves, the camera model and the wait for two test mails.
  test.setTimeout(180_000);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const next = () => button(text("onboarding.continue"));
  const heading = (name: string) => page.getByRole("heading", { level: 2, name });
  const stepButton = (n: 1 | 2 | 5) =>
    page
      .getByRole("navigation", { name: text("onboarding.steps.label") })
      .getByRole("button", { name: text(`onboarding.step.${n}`) });
  const c = (key: string) => text(`onboarding.connect.${key}`);
  const m = (key: string) => text(`onboarding.mail.${key}`);
  const task = (key: string) =>
    page.locator(".setup-task").filter({ has: page.getByText(m(`${key}.title`), { exact: true }) });

  // The admin signs in with Google like anyone else, so the session is fresh.
  const adminContext = await browser.newContext();
  const admin = await adminContext.newPage();
  await admin.goto("/login");
  await admin.getByRole("link", { name: text("signin.google") }).click();
  await expect(admin).toHaveURL((url) => url.pathname === "/");
  const listed = async () => {
    const res = await admin.request.get("/api/admin/allowlist");
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      data: { entries: { email: string; signedIn: boolean; state: string | null }[] };
    };
    return body.data.entries.find((e) => e.email === EMAIL);
  };

  await test.step("an address that is not on the allowlist is refused", async () => {
    await signInAs(page, EMAIL);
    await expect(page).toHaveURL(/\/login\?error=identity\.not_allowed$/);
    await expect(
      page.getByRole("alert").filter({ hasText: text("signin.error.not_allowed") }),
    ).toBeVisible();
    await page.goto("/budget");
    await expect(page).toHaveURL(/\/login$/);
    expect(await listed()).toBeUndefined();
  });

  await test.step("once the admin lists it, the same account is kept on setup", async () => {
    const added = await admin.request.post("/api/admin/allowlist", { data: { email: EMAIL } });
    expect(added.status()).toBe(201);
    expect(await listed()).toMatchObject({ signedIn: false, state: null });
    await signInAs(page, EMAIL);
    await expect(page).toHaveURL(/\/onboarding$/);
    await page.goto("/budget");
    await expect(page).toHaveURL(/\/onboarding$/);
    expect(await listed()).toMatchObject({ signedIn: true, state: "onboarding" });
  });

  await test.step("Vietnamese is preselected and English switches the whole screen", async () => {
    await expect(page.getByRole("navigation", { name: VI["nav.label"]! })).toHaveCount(0);
    await expect(button(VI["onboarding.lang.vi"]!)).toHaveAttribute("aria-pressed", "true");
    const saved = page.waitForResponse(
      (res) => res.url().includes("/api/profile/locale") && res.request().method() === "PUT",
    );
    await button(text("onboarding.lang.en")).click();
    await expect(
      page.getByRole("heading", { level: 1, name: text("onboarding.title") }),
    ).toBeVisible();
    expect((await saved).ok()).toBe(true);
    await page.reload();
    await expect(stepButton(1)).toHaveAttribute("aria-current", "step");
    await expect(button(text("onboarding.lang.en"))).toHaveAttribute("aria-pressed", "true");
  });

  await test.step("the tour can be skipped", async () => {
    await expect(page.getByText(text("onboarding.tour.title"))).toBeVisible();
    await button(text("onboarding.skip")).click();
    await expect(stepButton(2)).toHaveAttribute("aria-current", "step");
  });

  await test.step("step 2 takes some answers and leaves the rest to the templates", async () => {
    await page.getByLabel(text("onboarding.qa.wake")).fill("06:30");
    await page.getByLabel(text("onboarding.qa.sleep")).fill("22:30");
    await page.getByLabel(text("onboarding.qa.cycleTotal")).fill("9000000");
    await page.getByLabel(text("onboarding.qa.cycleWeeks")).fill("4");
    await next().click();
    await expect(heading(c("title"))).toBeVisible();
    await button(text("onboarding.back")).click();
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

  await test.step("signing early names every open required item", async () => {
    await stepButton(5).click();
    await signCommitment(page);
    const refusal = page.getByRole("alert").filter({
      hasText: text("onboarding.sign.error.incomplete").split("{items}")[0]!,
    });
    await expect(refusal).toBeVisible({ timeout: 30_000 });
    for (const item of REQUIRED_ITEMS) {
      await expect(refusal).toContainText(text(`onboarding.sign.missing.${item}`));
    }
    await expect(page).toHaveURL(/\/onboarding$/);
    expect(await listed()).toMatchObject({ state: "onboarding" });
  });

  await test.step("signing in again resumes at the connections", async () => {
    await signInAs(page, EMAIL);
    await expect(page).toHaveURL(/\/onboarding$/);
    await expect(heading(c("title"))).toBeVisible();
    await expect(next()).toHaveCount(0);
  });

  await test.step("a refused LLM key is named and the right one passes its test call", async () => {
    await page.getByLabel(c("key.label")).fill("sk-ant-made-up-wrong");
    await button(c("key.action")).click();
    await expect(
      page.getByRole("alert").filter({ hasText: c("error.ai.key_refused") }),
    ).toBeVisible();
    await expect(next()).toHaveCount(0);
    await page.getByLabel(c("key.label")).fill(DEMO_KEY);
    await button(c("key.action")).click();
    const result = c("key.result")
      .replace("{provider}", c("key.provider.anthropic"))
      .replace("{count}", "4");
    await expect(page.getByText(result)).toBeVisible();
  });

  await test.step("the Telegram bot is linked only with the code it sent", async () => {
    await page.getByLabel(c("chat.telegram.tokenLabel")).fill(DEMO_BOT_TOKEN);
    await page.getByLabel(c("chat.telegram.usernameLabel")).fill(DEMO_BOT_USERNAME);
    await button(c("chat.action")).click();
    await expect(page.getByText(c("chat.telegram.stage2"))).toBeVisible();
    const started = await page.request.get(`${DEMO_BOTS_URL}/telegram/start`);
    const { replies } = (await started.json()) as { replies: string[] };
    const code = /\d{6}/.exec(replies.at(-1) ?? "")?.[0];
    expect(code).toBeDefined();
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, "0");
    await page.getByLabel(c("chat.code")).fill(wrong);
    await button(c("chat.confirm")).click();
    await expect(
      page.getByRole("alert").filter({ hasText: c("error.notify.invalid_code") }),
    ).toBeVisible();
    await page.getByLabel(c("chat.code")).fill(code!);
    await button(c("chat.confirm")).click();
    await expect(page.getByText(c("chat.result"))).toBeVisible();
  });

  await test.step("no response returns the stored key or bot token", async () => {
    for (const path of ["/api/keys", "/api/notify/channels/telegram"]) {
      const res = await page.request.get(path);
      expect(res.status()).toBe(200);
      const body = await res.text();
      expect(body).not.toContain(DEMO_KEY);
      expect(body).not.toContain(DEMO_BOT_TOKEN);
    }
  });

  await test.step("the time zone is confirmed and a camera preview is analysed", async () => {
    await button(c("tz.action")).click();
    await expect(page.getByText(c("tz.result"))).toBeVisible();
    await expect(next()).toHaveCount(0);
    await button(c("perm.action")).click();
    await expect(page.getByLabel(c("perm.preview"))).toBeVisible();
    await expect(next()).toBeVisible({ timeout: 30_000 });
    await next().click();
    await expect(heading(m("title"))).toBeVisible();
    await expect(next()).toHaveCount(0);
  });

  await test.step("committing the receipt email records the consent", async () => {
    await button(m("commit.press")).click();
    await expect(button(m("commit.done"))).toHaveAttribute("aria-pressed", "true");
    await expect(task("commit")).toHaveAttribute("data-done", "true");
    await expect(next()).toHaveCount(0);
  });

  await test.step("a penalty savings and a spending account are declared", async () => {
    const tabs = page.getByRole("group", { name: m("accounts.tabs") });
    for (const [i, account] of DEMO_ACCOUNTS.entries()) {
      await tabs
        .getByRole("button", { name: m("accounts.tab").split("{n}")[0] + String(i + 1) })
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
    await expect(page.getByText(m("accounts.status.complete"))).toBeVisible();
    await expect(task("accounts")).toHaveAttribute("data-done", "true");
    await expect(next()).toHaveCount(0);
  });

  await test.step("the user states that Gmail forwarding is set up", async () => {
    // The address of this account, which the user adds in Gmail.
    await expect(page.getByText(/u-\w+@in\.mywife\.example/)).toBeVisible();
    await expect(button(m("forward.confirm"))).toHaveCount(0);
    await button(m("forward.sent")).click();
    await button(m("forward.confirm")).click();
    await expect(task("forward")).toHaveAttribute("data-done", "true");
    await expect(next()).toHaveCount(0);
  });

  await test.step("the step passes only when the test mail of each account is read", async () => {
    await button(m("test.action")).click();
    await expect(page.locator('.setup-test-state[data-state="waiting"]')).toHaveCount(2);
    await expect(next()).toHaveCount(0);
    const sent = await page.request.get(
      `${DEMO_BOTS_URL}/bank/test-receipt?email=${encodeURIComponent(EMAIL)}`,
    );
    expect(await sent.json()).toEqual({ delivered: 2 });
    await expect(page.getByText(m("result.title"))).toBeVisible({ timeout: 30_000 });
    for (const { number } of DEMO_ACCOUNTS) {
      await expect(page.getByText(`•••• ${number.slice(-4)} · `)).toBeVisible();
    }
    await expect(page.getByText(m("result.valid"), { exact: true })).toBeVisible();
    await expect(task("test")).toHaveAttribute("data-done", "true");
  });

  await test.step("signing the commitment activates the account and opens Home", async () => {
    await next().click();
    await signCommitment(page);
    await expect(page).toHaveURL((url) => url.pathname === "/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(text("home.title"));
    expect(await listed()).toMatchObject({ state: "active" });
  });

  await test.step("setup is not shown again, also after a new sign-in", async () => {
    await page.goto("/onboarding");
    await expect(page).toHaveURL((url) => url.pathname === "/");
    await signInAs(page, EMAIL);
    await expect(page).toHaveURL((url) => url.pathname === "/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(text("home.title"));
  });

  await test.step("Settings offers no data download and no account deletion", async () => {
    await page.goto("/settings?section=privacy");
    await expect(page.getByRole("heading", { name: text("settings.privacy.title") })).toBeVisible();
    for (const key of ["privacy.export.button", "privacy.delete.open"]) {
      await expect(button(text(key))).toHaveCount(0);
    }
  });

  await adminContext.close();
});

test("onboarding: the code of the Gmail forwarding mail is shown", async ({ page }) => {
  // The demo account at step 4: its confirmation mail has already arrived.
  await page.goto(`${DEMO_LOGIN_URL}/demo-login/bank-mail`);
  await expect(page).toHaveURL(/\/onboarding$/);
  const saved = await page.request.put("/api/profile/locale", { data: { locale: "en" } });
  expect(saved.ok()).toBe(true);
  await page.reload();
  await page
    .getByRole("button", { name: text("onboarding.mail.forward.sent"), exact: true })
    .click();
  await expect(
    page.getByText(text("onboarding.mail.forward.code").replace("{code}", DEMO_CONFIRMATION_CODE)),
  ).toBeVisible();
});

/**
 * Signs in as a Google account of the fake provider: starts the flow for the binding cookie and
 * state, then answers the callback as `email`.
 */
async function signInAs(page: Page, email: string) {
  await page.context().clearCookies();
  const start = await page.request.get("/api/auth/google", { maxRedirects: 0 });
  expect(start.status()).toBe(302);
  const authorize = new URL(start.headers()["location"]!, "http://web.invalid");
  const callback = new URLSearchParams({
    code: `fake:${email}`,
    state: authorize.searchParams.get("state")!,
  });
  await page.goto(`/api/auth/google/callback?${callback}`);
}

/** Ticks the commitment lines of step 5; the signature is offered only after that. */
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
