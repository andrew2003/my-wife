import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SettingsModelView } from "../components/settings-model-view";
import { createModelStore, stampOf, type ModelState } from "../lib/settings-model";
import { NAV_AREAS } from "../lib/nav";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { fail, fakeGateway, ok, type Routes } from "./settings-fake";

const NOW = new Date("2026-11-28T02:35:00.000Z"); // 09:35 in Vietnam
const AT = "2026-11-28T02:12:00.000Z"; // 09:12
const MODELS = ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];

const key = (over: Record<string, unknown> = {}) => ({
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  keyId: "key-1",
  valid: true,
  role: "primary",
  lastTest: { at: AT, result: "ok" },
  ...over,
});
const tested = (result: "ok" | "refused" | "unreachable") => ({ lastTest: { at: AT, result } });

const routes = (over: Routes = {}): Routes => ({
  "GET /api/keys": ok({ keys: [key()], nextCursor: null }),
  "GET /api/models": ok({ models: MODELS, fetchedAt: AT, lastTest: { at: AT, result: "ok" } }),
  "GET /api/settings": ok({ values: { "calendar.time_zone": "Asia/Ho_Chi_Minh" } }),
  ...over,
});

async function setup(over: Routes = {}) {
  const gateway = fakeGateway(routes(over));
  let last: ModelState | undefined;
  const store = createModelStore((s) => (last = s), gateway.fetch);
  await store.load();
  return { gateway, store, state: () => last ?? store.state() };
}

const noop = () => undefined;
const render = (state: ModelState, locale: "en" | "vi" = "en") =>
  renderToStaticMarkup(
    h(SettingsModelView, {
      locale,
      state,
      now: NOW,
      actions: { onKeyButton: noop, onDraft: noop, onTest: noop, onRefresh: noop },
    }),
  );
const esc = (text: string) => renderToStaticMarkup(h("i", null, text)).slice(3, -4);

describe("the saved key line", () => {
  const line = (text: string, lastFour: string) => esc(text.replace("{lastFour}", lastFour));

  it.each([
    ["en", en],
    ["vi", vi],
  ] as const)("shows the last four characters the server returned (%s)", async (locale, t) => {
    const stored = key({ lastFour: "9x7q" });
    const { state } = await setup({ "GET /api/keys": ok({ keys: [stored], nextCursor: null }) });
    const html = render(state(), locale);
    expect(html).toContain(line(t["settings.model.key_hint"], "9x7q"));
    expect(html).not.toContain(esc(t["settings.model.key_saved"]));
  });

  it.each([
    ["null", { lastFour: null }],
    ["absent", {}],
  ])("keeps the fixed mask when the hint is %s", async (_, over) => {
    const { state } = await setup({
      "GET /api/keys": ok({ keys: [key(over)], nextCursor: null }),
    });
    expect(render(state())).toContain(esc(en["settings.model.key_saved"]));
  });

  it("never takes the hint from the typed key", async () => {
    const { store, state } = await setup({
      "POST /api/keys": ok({ key: key({ lastFour: null }), models: MODELS }),
    });
    await store.keyButton();
    store.draft("sk-made-up-typed-zzzz");
    await store.keyButton();
    expect(JSON.stringify(state())).not.toContain("zzzz");
    expect(render(state())).toContain(esc(en["settings.model.key_saved"]));
  });
});

describe("a failed last test call", () => {
  const failed = (locale: typeof en, time: string) =>
    esc(locale["settings.model.last_failed"].replace("{time}", time));

  it.each(["refused", "unreachable"] as const)("shows its time on load when %s", async (result) => {
    const stored = key(tested(result));
    const { state } = await setup({ "GET /api/keys": ok({ keys: [stored], nextCursor: null }) });
    const html = render(state());
    expect(html).toContain(failed(en, "09:12"));
    expect(html).toMatch(/role="status"[^>]*data-tone="late"/);
    expect(html).not.toContain("success at");
    expect(render(state(), "vi")).toContain(failed(vi, "09:12"));
  });

  it("adds the day when it was not today", async () => {
    const at = "2026-11-27T02:12:00.000Z";
    const stored = key({ lastTest: { at, result: "refused" } });
    const { state } = await setup({ "GET /api/keys": ok({ keys: [stored], nextCursor: null }) });
    expect(render(state())).toContain(failed(en, "09:12 27/11"));
  });
});

describe("model and key on load", () => {
  it("shows the fixed mask, the last successful test, both tiles and the models", async () => {
    const html = render((await setup()).state());
    expect(html).toContain(en["settings.model.help"].slice(0, 30));
    expect(html).toContain(esc(en["settings.model.key_saved"]));
    expect(html).toContain('role="status"');
    expect(html).toContain("Last test call: success at 09:12");
    expect(html).toContain(">Anthropic<");
    expect(html).toContain(">claude-sonnet-5-5<");
    expect(MODELS.every((m) => html.includes(`>${m}<`))).toBe(true);
    expect(html.match(/>In use</g)).toHaveLength(1);
    expect(html.match(/>Available</g)).toHaveLength(3);
    expect(html).toContain("Switch with the command: /model claude-opus-5-5");
    expect(html).not.toContain("/model claude-sonnet-5-5");
    expect(html).toContain("List last updated: today 09:12.");
    expect(html).toContain(`aria-label="${en["settings.model.list_label"]}"`);
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('href="/inbox"');
    expect(html).not.toContain('role="alert"');
  });

  it("has no input until Replace key, then only the API key input", async () => {
    const { store, state } = await setup();
    expect(render(state())).not.toMatch(/<(input|select|textarea)/);
    expect(render(state())).toContain(`>${en["settings.model.replace"]}<`);
    await store.keyButton();
    const html = render(state());
    expect(html.match(/<(input|select|textarea)/g)).toHaveLength(1);
    expect(html).toMatch(/<input[^>]*type="password"/);
    expect(html).toContain('autoComplete="off"');
    expect(html).toContain(esc(en["settings.model.key_editing"]));
    expect(html).toContain(`>${en["settings.model.save"]}<`);
  });

  it("is drawn in Vietnamese too", async () => {
    const html = render((await setup()).state(), "vi");
    expect(html).toContain(vi["settings.model.open_inbox"]);
    expect(html).toContain("hôm nay 09:12");
  });

  it.each(["refused", "unreachable"] as const)(
    "shows an alert and no success pill when the last test was %s",
    async (result) => {
      const stored = key(tested(result));
      const html = render(
        (await setup({ "GET /api/keys": ok({ keys: [stored], nextCursor: null }) })).state(),
      );
      const text =
        result === "refused"
          ? en["onboarding.connect.error.ai.key_refused"]
          : en["settings.model.unreachable"];
      expect(html).toContain('role="alert"');
      expect(html).toContain(esc(text));
      expect(html).not.toContain("success at");
      expect(html).toContain("Last test call: failed at 09:12");
    },
  );

  it("shows neither without a recorded test", async () => {
    const stored = key({ lastTest: null });
    const html = render(
      (await setup({ "GET /api/keys": ok({ keys: [stored], nextCursor: null }) })).state(),
    );
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('role="alert"');
  });

  it("reads Not set up without a key, with Test call disabled and Replace key working", async () => {
    const { store, state } = await setup({
      "GET /api/keys": ok({ keys: [], nextCursor: null }),
      "GET /api/models": ok({ models: [], fetchedAt: null, lastTest: null }),
    });
    const html = render(state());
    expect(html.match(new RegExp(`>${en["settings.model.unset"]}<`, "g"))).toHaveLength(3);
    expect(html).toMatch(new RegExp(`disabled=""[^>]*>${en["settings.model.test"]}<`));
    expect(html).not.toContain(en["settings.model.list"]);
    await store.keyButton();
    expect(render(state())).toContain('type="password"');
  });

  it("reads Not set up in the model tile for a model id of unknown", async () => {
    const stored = key({ model: "unknown", valid: false, lastTest: null });
    const html = render(
      (await setup({ "GET /api/keys": ok({ keys: [stored], nextCursor: null }) })).state(),
    );
    expect(html).toContain(">Anthropic<");
    expect(html).toContain(`>${en["settings.model.unset"]}<`);
    expect(html).not.toContain(">unknown<");
  });

  it("leaves out the list and its date when there is no list", async () => {
    const html = render(
      (
        await setup({
          "GET /api/models": ok({ models: [], fetchedAt: null, lastTest: null }),
        })
      ).state(),
    );
    expect(html).not.toContain(en["settings.model.list"]);
    expect(html).not.toContain("List last updated");
    expect(html).toContain(esc(en["settings.model.switch_help"]));
    expect(html).toContain('href="/inbox"');
  });

  it("fails as one card with a retry, and keeps the default zone when settings fail", async () => {
    const broken = await setup({ "GET /api/models": fail("x", 500) });
    const html = render(broken.state());
    expect(html).toContain(en["settings.contract.row_failed"]);
    expect(html).toContain(`>${en["settings.retry"]}<`);
    const noZone = await setup({ "GET /api/settings": fail("x", 500) });
    expect(render(noZone.state())).toContain("success at 09:12");
  });

  it("shows a skeleton while loading", () => {
    const store = createModelStore(noop, fakeGateway({}).fetch);
    expect(render(store.state())).toContain(en["settings.loading"]);
  });
});

describe("times", () => {
  it("adds the day when it is not today in the saved zone", () => {
    expect(stampOf(AT, "Asia/Ho_Chi_Minh", NOW)).toEqual({
      time: "09:12",
      day: "28/11",
      today: true,
    });
    expect(stampOf("2026-11-27T02:12:00.000Z", "Asia/Ho_Chi_Minh", NOW).today).toBe(false);
  });
  it("writes 09:12 27/11 in the pill and 27/11 09:12 over the list", async () => {
    const at = "2026-11-27T02:12:00.000Z";
    const stored = key({ lastTest: { at, result: "ok" } });
    const html = render(
      (
        await setup({
          "GET /api/keys": ok({ keys: [stored], nextCursor: null }),
          "GET /api/models": ok({ models: MODELS, fetchedAt: at, lastTest: null }),
        })
      ).state(),
    );
    expect(html).toContain("success at 09:12 27/11");
    expect(html).toContain("List last updated: 27/11 09:12.");
  });
});

describe("saving a key", () => {
  it("closes an empty save and calls nothing", async () => {
    const { store, state, gateway } = await setup();
    await store.keyButton();
    store.draft("   ");
    await store.keyButton();
    expect(state().editing).toBe(false);
    expect(gateway.sent("POST")).toEqual([]);
  });

  it("closes the input after a valid save and reads keys and models again", async () => {
    const { store, state, gateway } = await setup({
      "POST /api/keys": ok({ key: key(), models: MODELS }),
    });
    await store.keyButton();
    store.draft(" sk-new ");
    await store.keyButton();
    expect(gateway.calls.find((c) => c.method === "POST")?.body).toEqual({ apiKey: "sk-new" });
    expect(gateway.sent("GET").filter((u) => u === "/api/keys")).toHaveLength(2);
    expect(gateway.sent("GET").filter((u) => u === "/api/models")).toHaveLength(2);
    expect(JSON.stringify(state())).not.toContain("sk-new");
    const html = render(state());
    expect(state().editing).toBe(false);
    expect(html).toContain(esc(en["settings.model.just_ok"]));
    expect(html).toContain("List last updated: just now.");
  });

  it.each([
    ["refused", en["onboarding.connect.error.ai.key_refused"]],
    ["unreachable", en["settings.model.unreachable"]],
  ] as const)(
    "keeps the input open and the old key when the new one is %s",
    async (result, text) => {
      const { store, state } = await setup({
        "POST /api/keys": ok({ key: key({ valid: false, ...tested(result) }), models: [] }),
      });
      await store.keyButton();
      store.draft("sk-wrong");
      await store.keyButton();
      const html = render(state());
      expect(state().editing).toBe(true);
      expect(state().draft).toBe("");
      expect(JSON.stringify(state())).not.toContain("sk-wrong");
      expect(html).toContain(esc(text));
      expect(html).not.toContain('role="status"');
      // The stored key stays: the tiles and the list are as before.
      expect(html).toContain(">claude-sonnet-5-5<");
    },
  );

  it("names a refusal code with the line setup uses", async () => {
    const { store, state } = await setup({
      "POST /api/keys": fail("ai.provider_unknown", 422),
    });
    await store.keyButton();
    store.draft("zzz");
    await store.keyButton();
    expect(state().alertKey).toBe("onboarding.connect.error.ai.provider_unknown");
    expect(state().editing).toBe(true);
    expect(state().draft).toBe("");
  });
});

describe("test call", () => {
  it("sends no body and shows the just-tested pill with the new list", async () => {
    const { store, state, gateway } = await setup({
      "POST /api/keys/test": ok({ key: key(), models: ["m-new"], fetchedAt: AT }),
    });
    await store.test();
    expect(gateway.calls.at(-1)).toEqual({
      method: "POST",
      url: "/api/keys/test",
      body: undefined,
    });
    const html = render(state());
    expect(html).toContain(esc(en["settings.model.just_ok"]));
    expect(html).toContain(">m-new<");
    expect(html).toContain("just now");
  });

  it.each([
    [
      "a refused provider",
      ok({ key: key(tested("refused")), models: MODELS, fetchedAt: AT }),
      "onboarding.connect.error.ai.key_refused",
    ],
    [
      "an unreachable provider",
      ok({ key: key(tested("unreachable")), models: MODELS, fetchedAt: AT }),
      "settings.model.unreachable",
    ],
    ["a failed test", fail("ai.key_test_failed", 500), "settings.model.unreachable"],
    [
      "no secrets key",
      fail("ai.secrets_unavailable", 503),
      "onboarding.connect.error.ai.secrets_unavailable",
    ],
  ] as const)("shows the alert and no pill for %s", async (_, reply, alertKey) => {
    const { store, state } = await setup({ "POST /api/keys/test": reply });
    await store.test();
    expect(state().alertKey).toBe(alertKey);
    const html = render(state());
    expect(html).not.toContain("success");
    const result = "body" in reply && JSON.stringify(reply.body).includes('"lastTest"');
    expect(html.includes("Last test call: failed at 09:12")).toBe(result);
  });

  it("uses the unreachable line on a network failure", async () => {
    const { store, state } = await setup({ "POST /api/keys/test": "network" });
    await store.test();
    expect(state().alertKey).toBe("settings.model.unreachable");
  });

  it("tests the stored key while the input is open", async () => {
    const { store, state, gateway } = await setup({
      "POST /api/keys/test": ok({ key: key(), models: MODELS, fetchedAt: AT }),
    });
    await store.keyButton();
    store.draft("sk-half");
    await store.test();
    expect(state().editing).toBe(true);
    expect(gateway.calls.at(-1)?.body).toBeUndefined();
  });
});

describe("the old models page", () => {
  it("keeps its route, which now redirects to the section", () => {
    expect(NAV_AREAS.find((a) => a.id === "settings")?.routes).toContain("/settings/models");
    const page = readFileSync(join(import.meta.dirname, "../app/settings/models/page.tsx"), "utf8");
    expect(page).toContain('redirect("/settings?section=model")');
  });
});
