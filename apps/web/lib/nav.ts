/** The seven tabs of the top bar, in canvas order. */
export type NavAreaId =
  "home" | "schedule" | "budget" | "routines" | "messages" | "todo" | "settings";

export interface NavItem {
  href: string;
  labelKey: string;
  /** Only rendered for administrators; the API still enforces the role. */
  adminOnly?: boolean;
}

export interface NavArea {
  id: NavAreaId;
  labelKey: string;
  /** Page routes (Next.js notation, dynamic segments in brackets) owned by this area. */
  routes: readonly string[];
  /** Destinations of the area; the first one is where the tab links. */
  items: readonly NavItem[];
}

/** Routes that belong to no area: first-run flows with no navigation. */
export const EXCLUDED_ROUTES: readonly string[] = ["/onboarding"];

/** Seven navigation areas. Every page route is in exactly one area or in EXCLUDED_ROUTES. */
export const NAV_AREAS: readonly NavArea[] = [
  {
    id: "home",
    labelKey: "nav.home",
    routes: ["/", "/schedule/today", "/monitor"],
    items: [
      { href: "/", labelKey: "nav.home" },
      { href: "/schedule/today", labelKey: "nav.today" },
    ],
  },
  {
    id: "schedule",
    labelKey: "nav.schedule",
    routes: ["/schedule", "/schedule/review", "/schedule/calendar", "/schedule/sheet"],
    items: [
      { href: "/schedule", labelKey: "nav.schedule" },
      { href: "/schedule/calendar", labelKey: "nav.calendar" },
      { href: "/schedule/review", labelKey: "nav.review" },
      { href: "/schedule/sheet", labelKey: "nav.sheet" },
    ],
  },
  {
    id: "budget",
    labelKey: "nav.budget",
    routes: [
      "/budget",
      "/budget/funding",
      "/budget/sheet",
      "/anomalies",
      "/contract",
      "/penalties",
      "/debts",
      "/cycle-close",
      "/receipts/[id]",
    ],
    items: [
      { href: "/budget", labelKey: "nav.budget" },
      { href: "/budget/sheet", labelKey: "nav.budget_sheet" },
      { href: "/debts", labelKey: "nav.debts" },
      { href: "/cycle-close", labelKey: "nav.cycle_close" },
      { href: "/anomalies", labelKey: "nav.anomalies" },
      { href: "/penalties", labelKey: "nav.penalties" },
      { href: "/contract", labelKey: "nav.contract" },
    ],
  },
  {
    id: "routines",
    labelKey: "nav.routines",
    routes: ["/routines", "/routines/sleep", "/faults"],
    items: [
      { href: "/routines", labelKey: "nav.routines" },
      { href: "/routines/sleep", labelKey: "nav.sleep" },
      { href: "/faults", labelKey: "nav.faults" },
    ],
  },
  {
    id: "messages",
    labelKey: "nav.inbox",
    routes: ["/inbox"],
    items: [{ href: "/inbox", labelKey: "nav.inbox" }],
  },
  {
    id: "todo",
    labelKey: "nav.todo",
    routes: ["/todo"],
    items: [{ href: "/todo", labelKey: "nav.todo" }],
  },
  {
    id: "settings",
    labelKey: "nav.settings",
    routes: [
      "/settings",
      "/settings/models",
      "/settings/appearance",
      "/settings/persona",
      "/settings/commands",
      "/settings/expressions",
      "/settings/privacy",
      "/credits",
      "/admin",
    ],
    items: [
      { href: "/settings", labelKey: "nav.settings" },
      { href: "/settings/models", labelKey: "nav.models" },
      { href: "/settings/appearance", labelKey: "nav.appearance" },
      { href: "/settings/persona", labelKey: "nav.persona" },
      { href: "/settings/commands", labelKey: "nav.commands" },
      { href: "/settings/expressions", labelKey: "nav.expressions" },
      { href: "/settings/privacy", labelKey: "nav.privacy" },
      { href: "/credits", labelKey: "nav.credits" },
      { href: "/admin", labelKey: "nav.admin", adminOnly: true },
    ],
  },
];

/** One entry per tab: where it links and what it is called. */
export const NAV_TABS: readonly { id: NavAreaId; href: string; labelKey: string }[] = NAV_AREAS.map(
  (a) => ({ id: a.id, href: a.items[0]?.href ?? "/", labelKey: a.labelKey }),
);

/** Flat list of every destination, kept for callers that need all labels. */
export const NAV_ITEMS: readonly NavItem[] = NAV_AREAS.flatMap((a) => a.items);

function matches(pattern: string, path: string): boolean {
  const p = pattern.split("/");
  const s = path.split("/");
  return (
    p.length === s.length && p.every((seg, i) => (seg.startsWith("[") ? !!s[i] : seg === s[i]))
  );
}

/** The one area a concrete path belongs to, or null for excluded or unknown paths. */
export function areaForRoute(path: string): NavAreaId | null {
  const clean = path.length > 1 ? path.replace(/\/+$/, "") : path;
  return NAV_AREAS.find((a) => a.routes.some((r) => matches(r, clean)))?.id ?? null;
}

/** Areas with admin-only items removed unless the role is admin. */
export function visibleAreas(role: string): NavArea[] {
  return NAV_AREAS.map((a) => ({
    ...a,
    items: a.items.filter((i) => !i.adminOnly || role === "admin"),
  }));
}

/** Pages of the area that owns the path, for the in-page sub-navigation (none for a one-page area). */
export function subNavItems(path: string, role: string): readonly NavItem[] {
  const id = areaForRoute(path);
  const items = visibleAreas(role).find((a) => a.id === id)?.items ?? [];
  return items.length > 1 ? items : [];
}
