import { beforeEach, describe, expect, it, vi } from "vitest";

const context = vi.hoisted(() => ({ user: null as null | Record<string, string> }));
const forbidden = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("forbidden");
  }),
);

vi.mock("next/navigation", () => ({ forbidden }));
vi.mock("../lib/request-context", () => ({
  getRequestContext: async () => ({ locale: "en", user: context.user, path: "/admin" }),
}));

const open = async () => {
  const { default: AdminPage } = await import("../app/admin/page");
  return AdminPage({ searchParams: Promise.resolve({}) });
};

describe("/admin access", () => {
  // Braces: a function returned from a hook would run as its teardown.
  beforeEach(() => {
    forbidden.mockClear();
  });

  it("is forbidden for an active non-admin", async () => {
    context.user = { role: "user", state: "active", email: "u@example.test" };
    await expect(open()).rejects.toThrow("forbidden");
  });
  it("opens for an admin", async () => {
    context.user = { role: "admin", state: "active", email: "a@example.test" };
    await expect(open()).resolves.toBeTruthy();
    expect(forbidden).not.toHaveBeenCalled();
  });
  it.each([
    ["an anonymous visitor", null],
    ["an account in setup", { role: "user", state: "onboarding", email: "n@example.test" }],
  ])("leaves %s to the layout redirect", async (_name, user) => {
    context.user = user;
    await open();
    expect(forbidden).not.toHaveBeenCalled();
  });
});
