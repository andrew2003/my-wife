/** Whether a `busy` answer is due to the caller's own uploads (#1737). */
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createUploadBudget, UPLOAD_BODY_LIMIT } from "../src/upload-budget";

const L = UPLOAD_BODY_LIMIT;
const PHOTO = 100 * 1024;
const ME = "me";
const OTHER = "other";

type Budget = ReturnType<typeof createUploadBudget>;

/** One request up to its handler, as far as the budget sees it. */
function upload(
  budget: Budget,
  user: string,
  bytes: number,
  { waitMs = 30, wake = false, aloneAbove = Infinity } = {},
) {
  const route = budget.route({ maxWaitMs: waitMs, tooLarge: "x", wake, aloneAbove });
  const raw = Object.assign(new EventEmitter(), { destroyed: false });
  const req = { headers: { "content-length": String(bytes), "x-user-id": user } } as never;
  let refusal: unknown;
  const headers: Record<string, string> = {};
  const reply = {
    raw,
    code: () => reply,
    header: (name: string, value: string) => {
      headers[name] = value;
      return reply;
    },
    send: (body: { error: string }) => {
      const cause = headers["x-busy-cause"];
      refusal = { error: body.error, ...(cause ? { cause } : {}) };
    },
  };
  const answer = route.onRequest(req, reply as never).then(() => refusal);
  return { req, answer };
}

/** Uploads that got in and stay in. */
async function hold(budget: Budget, user: string, sizes: number[], aloneAbove = Infinity) {
  const rooms = [];
  for (const bytes of sizes) {
    const u = upload(budget, user, bytes, { aloneAbove });
    expect(await u.answer).toBeUndefined();
    const room = budget.start(u.req);
    room.decoded();
    rooms.push(room);
  }
  return rooms;
}

const times = (n: number, bytes: number) => Array.from({ length: n }, () => bytes);
const platform = { error: "busy" };
const own = { error: "busy", cause: "own" };

describe("who keeps ai busy", () => {
  it.each([
    ["my own uploads fill the budget", times(4, L), [], own],
    ["others fill the budget", [], times(4, L), platform],
    ["we fill it together and without mine there is room", times(2, L), times(2, L), own],
    ["there is no room even without mine", [100], [...times(3, L), L - 100], platform],
    ["my uploads take every place", times(32, 10), [], own],
    ["others take every place", [], times(32, 10), platform],
  ])("%s", async (_name, mine, others, expected) => {
    const budget = createUploadBudget(undefined);
    await hold(budget, OTHER, others);
    await hold(budget, ME, mine);
    expect(await upload(budget, ME, PHOTO, { wake: true }).answer).toEqual(expected);
  });

  it.each([
    [ME, own],
    [OTHER, platform],
  ])("a photo held alone by %s", async (holder, expected) => {
    const budget = createUploadBudget(undefined);
    await hold(budget, holder, [2000], 1000);
    expect(await upload(budget, ME, PHOTO, { wake: true }).answer).toEqual(expected);
  });

  it("counts an upload of mine that got in ahead while the photo waited", async () => {
    const budget = createUploadBudget(undefined);
    const rooms = await hold(budget, OTHER, times(4, L));
    const mine = upload(budget, ME, L, { waitMs: 500 });
    const wake = upload(budget, ME, L, { waitMs: 80, wake: true });
    rooms[0]!.release();
    expect(await mine.answer).toBeUndefined();
    expect(await wake.answer).toEqual(own);
  });

  it("remembers that mine were in the way, also after others took their room", async () => {
    const budget = createUploadBudget(undefined);
    await hold(budget, OTHER, times(3, L));
    const [mine] = await hold(budget, ME, [L]);
    const next = upload(budget, OTHER, L, { waitMs: 500 });
    const wake = upload(budget, ME, PHOTO, { waitMs: 80, wake: true });
    mine!.release();
    expect(await next.answer).toBeUndefined();
    expect(await wake.answer).toEqual(own);
  });
});
