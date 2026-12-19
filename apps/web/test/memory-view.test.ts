import type { Memory } from "@my-wife/contracts";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MemoryView, type MemoryViewProps } from "../components/memory-view";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const noop = () => undefined;
const actions = {
  onRefresh: noop,
  onEdit: noop,
  onDraft: noop,
  onLock: noop,
  onDelete: noop,
  onRetry: noop,
};
const memories: Memory[] = [
  { id: "a", fact: "Likes tea", source: "user_answer", createdAt: "2026-12-17T05:00:00.000Z" },
  { id: "b", fact: "No onions", source: "user_edit", createdAt: "2026-12-10T05:00:00.000Z" },
  { id: "c", fact: "Uses a tool", source: "tool_call", createdAt: "2026-12-01T05:00:00.000Z" },
];
const base: MemoryViewProps = {
  locale: "en",
  status: "ready",
  memories,
  maxFactLength: 300,
  timeZone: "Asia/Ho_Chi_Minh",
  open: {},
  alert: null,
  busy: null,
  actions,
};
const render = (p: Partial<MemoryViewProps> = {}) =>
  renderToStaticMarkup(h(MemoryView, { ...base, ...p }));

describe("memory view", () => {
  it("lists every fact in a bounded scroll area inside one card, in the given order", () => {
    const html = render();
    expect(html).toContain('class="settings-card"');
    expect(html).toContain(en["memory.title"]);
    expect(html).toContain(en["memory.hint"]);
    expect(html).toContain(`aria-label="${en["memory.list_label"]}"`);
    expect(html.indexOf("Likes tea")).toBeLessThan(html.indexOf("No onions"));
    expect(html.indexOf("No onions")).toBeLessThan(html.indexOf("Uses a tool"));
  });
  it("shows the source chip and the date of each row", () => {
    const html = render();
    expect(html).toContain(en["memory.source.user_answer"]);
    expect(html).toContain(en["memory.source.user_edit"]);
    expect(html).toContain(en["memory.source.tool_call"]);
    expect(html).toContain("17/12/2026");
  });
  it("renders locked rows: input disabled, Edit shown, Delete disabled", () => {
    const html = render();
    expect(html).toContain('data-locked="true"');
    expect(html).toContain(`>${en["memory.row.edit"]}<`);
    expect(html).not.toContain(`>${en["memory.row.lock"]}<`);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Delete<\/button>/);
  });
  it("an open row shows the draft in an enabled input, Lock and an enabled Delete", () => {
    const html = render({ open: { a: "Likes coffee" } });
    expect(html).toMatch(/<textarea[^>]*maxLength="300"[^>]*>Likes coffee<\/textarea>/);
    expect(html).toContain(`>${en["memory.row.lock"]}<`);
    expect(html).toContain('data-locked="false"');
    expect(html).toContain('data-locked="true"');
  });
  it("has no Add button, no search and no confirmation dialog", () => {
    const html = render();
    expect(html).not.toMatch(/\bAdd\b/);
    expect(html).not.toContain('type="search"');
    expect(html).not.toContain('role="dialog"');
  });
  it("shows one muted line that names /remember when the list is empty", () => {
    const html = render({ memories: [] });
    expect(html).toContain(en["memory.empty"]);
    expect(html).toContain("/remember");
  });
  it("shows the alert line with the reason when a write is refused", () => {
    const html = render({ alert: "memory_duplicate" });
    expect(html).toContain('role="alert"');
    expect(html).toContain(en["memory.error.memory_duplicate"]);
  });
  it("uses the general sentence for an unknown refusal", () => {
    expect(render({ alert: "whatever" })).toContain(en["memory.error.failed"]);
  });
  it("renders the loading and error states", () => {
    expect(render({ status: "loading" })).toContain(en["memory.loading"]);
    const error = render({ status: "error" });
    expect(error).toContain(en["memory.error"]);
    expect(error).toContain(en["memory.retry"]);
  });
  it("renders in Vietnamese", () => {
    const html = render({ locale: "vi" });
    expect(html).toContain(vi["memory.title"]);
    expect(html).toContain(vi["memory.source.user_answer"]);
  });
});

describe("memory view validation alert", () => {
  it("shows no Try again for a local check, since nothing can be retried", () => {
    const html = render({ alert: "memory_blank" });
    expect(html).toContain(en["memory.error.memory_blank"]);
    expect(html).not.toContain(en["memory.retry"]);
  });
});

describe("memory view retry", () => {
  it("shows Try again only for a failed write", () => {
    expect(render({ alert: "failed" })).toContain(en["memory.retry"]);
    for (const code of ["memory_duplicate", "memory_not_found", "memory_blank"])
      expect(render({ alert: code })).not.toContain(en["memory.retry"]);
  });
  it("puts the hint under the head as a full-width note, and uses no mw-in class", () => {
    const html = render();
    expect(html).not.toContain("mw-in");
    expect(html.indexOf("settings-card-head")).toBeLessThan(html.indexOf(en["memory.hint"]));
    expect(html).toMatch(/<\/div><span class="settings-note">/);
  });
});

describe("memory fact field", () => {
  it("is a one-row textarea so a long fact wraps instead of being cut off", () => {
    const long = "x ".repeat(150).trim();
    const html = render({ memories: [{ ...memories[0]!, fact: long }] });
    expect(html).toMatch(/<textarea[^>]*rows="1"[^>]*disabled=""[^>]*>/);
    expect(html).not.toMatch(/<input[^>]*memory-fact/);
    expect(html).toContain(long);
  });
});
