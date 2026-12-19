import type { CommandSuggestion, Sticker } from "@my-wife/contracts";
import { loadTimeZone } from "./budget-overview";
import {
  answerInboxQuestion,
  isCommandDraft,
  loadCommandSuggestions,
  loadInboxPage,
  sendChatMessage,
  type InboxFilter,
  type InboxItem,
  type OutgoingMessage,
} from "./inbox";

export type ThreadStatus = "loading" | "ready" | "error";

/** What the screen does with the scroll position once the new state is drawn. */
export type ScrollPlan = { kind: "bottom" } | { kind: "keep"; height: number } | null;

export interface ThreadState {
  status: ThreadStatus;
  /** In the order pages arrived (newest page first); the view sorts them. */
  items: InboxItem[];
  nextCursor: string | null;
  loadingOlder: boolean;
  filter: InboxFilter;
  timeZone: string;
  now: Date;
  busyId: string | null;
  replyError: boolean;
  sendError: boolean;
  /** A reload after a write failed; the thread on screen is kept. */
  refreshError: boolean;
  sending: boolean;
  draft: string;
  commands: CommandSuggestion[];
  stickersOpen: boolean;
  scroll: ScrollPlan;
}

export interface ThreadDeps {
  locale: string;
  loadPage: typeof loadInboxPage;
  loadZone: () => Promise<string>;
  answer: typeof answerInboxQuestion;
  send: typeof sendChatMessage;
  suggest: typeof loadCommandSuggestions;
  clock: () => Date;
}

export const defaultThreadDeps = (locale: string): ThreadDeps => ({
  locale,
  loadPage: loadInboxPage,
  loadZone: loadTimeZone,
  answer: answerInboxQuestion,
  send: sendChatMessage,
  suggest: loadCommandSuggestions,
  clock: () => new Date(),
});

/** Older page appended to the thread; an item already known is not added twice. */
export function appendOlder(prev: readonly InboxItem[], page: readonly InboxItem[]): InboxItem[] {
  const known = new Set(prev.map((i) => i.id));
  return [...prev, ...page.filter((i) => !known.has(i.id))];
}

/**
 * The state of the Messages thread and the writes on it, without React, so the rules can be
 * tested: the newest read wins, older pages never reach another filter, and a failed reload
 * never wipes what is on screen.
 */
export class ThreadStore {
  private current: ThreadState;
  private listeners = new Set<() => void>();
  private loadToken = 0;
  private suggestToken = 0;

  constructor(private readonly deps: ThreadDeps) {
    this.current = {
      status: "loading",
      items: [],
      nextCursor: null,
      loadingOlder: false,
      filter: "all",
      timeZone: "UTC",
      now: new Date(0),
      busyId: null,
      replyError: false,
      sendError: false,
      refreshError: false,
      sending: false,
      draft: "",
      commands: [],
      stickersOpen: false,
      scroll: null,
    };
  }

  getState = (): ThreadState => this.current;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<ThreadState>): void {
    this.current = { ...this.current, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** The screen has applied the scroll plan. */
  scrolled(): void {
    if (this.current.scroll !== null) this.set({ scroll: null });
  }

  /** Reads the first page. Quiet keeps the thread on screen and reports a failure as an alert. */
  async load(filter: InboxFilter, quiet: boolean): Promise<void> {
    const token = ++this.loadToken;
    if (quiet) this.set({ filter });
    else {
      this.set({ filter, status: "loading", loadingOlder: false, refreshError: false });
    }
    const [page, timeZone] = await Promise.all([this.deps.loadPage(filter), this.deps.loadZone()]);
    // A newer read (another filter, or a read after a write) wins.
    if (token !== this.loadToken) return;
    const now = this.deps.clock();
    if (page.status === "ready") {
      this.set({
        status: "ready",
        items: page.items,
        nextCursor: page.nextCursor,
        loadingOlder: false,
        refreshError: false,
        timeZone,
        now,
        scroll: { kind: "bottom" },
      });
    } else if (quiet && this.current.status === "ready") {
      this.set({ refreshError: true, loadingOlder: false, timeZone, now });
    } else {
      this.set({
        status: "error",
        items: [],
        nextCursor: null,
        loadingOlder: false,
        timeZone,
        now,
      });
    }
  }

  /** Reads the next older page; `height` is the scroll height before it is drawn. */
  async loadOlder(height: number): Promise<void> {
    const { nextCursor, loadingOlder, status, filter } = this.current;
    if (!nextCursor || loadingOlder || status !== "ready") return;
    const token = this.loadToken;
    this.set({ loadingOlder: true });
    const page = await this.deps.loadPage(filter, nextCursor);
    // The filter changed or the thread was read again while this page was on its way.
    if (token !== this.loadToken) return;
    if (page.status === "ready") {
      this.set({
        items: appendOlder(this.current.items, page.items),
        nextCursor: page.nextCursor,
        loadingOlder: false,
        scroll: { kind: "keep", height },
      });
    } else this.set({ loadingOlder: false });
  }

  async answer(questionId: string, value: string): Promise<void> {
    this.set({ busyId: questionId, replyError: false });
    const res = await this.deps.answer(questionId, value);
    this.set({ busyId: null });
    if (res.status === "error") {
      this.set({ replyError: true });
      return;
    }
    // Accepted or answered elsewhere: the thread now holds the answer and the confirmation.
    await this.load(this.current.filter, true);
  }

  async send(message: OutgoingMessage): Promise<void> {
    this.set({ sending: true, sendError: false });
    const res = await this.deps.send(message);
    if (!res.ok) {
      // The draft stays so nothing the user wrote is lost.
      this.set({ sending: false, sendError: true });
      return;
    }
    this.set({
      sending: false,
      stickersOpen: false,
      ...("text" in message ? { draft: "", commands: [] } : {}),
    });
    await this.load(this.current.filter, true);
  }

  sendDraft(): Promise<void> {
    const text = this.current.draft.trim();
    if (text === "" || this.current.sending) return Promise.resolve();
    return this.send({ text });
  }

  sendSticker(sticker: Sticker): Promise<void> {
    return this.send({ sticker });
  }

  setDraft(draft: string): Promise<void> {
    const token = ++this.suggestToken;
    this.set({ draft, sendError: false });
    if (!isCommandDraft(draft)) {
      this.set({ commands: [] });
      return Promise.resolve();
    }
    return this.deps.suggest(draft, this.deps.locale).then((res) => {
      // Only the latest draft decides the list.
      if (token === this.suggestToken) {
        this.set({ commands: res.status === "ready" ? res.items : [] });
      }
    });
  }

  toggleStickers(): void {
    this.set({ stickersOpen: !this.current.stickersOpen });
  }
}
