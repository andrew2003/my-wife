/** A fake gateway for the Settings tests: replies per "METHOD url", and a log of the calls. */
export interface Call {
  method: string;
  url: string;
  body: unknown;
}
export interface Reply {
  status?: number;
  body: unknown;
}
export type Routes = Record<string, Reply | Reply[] | "network">;

export const ok = (data: unknown): Reply => ({ body: { ok: true, data } });
export const fail = (code: string, status = 400): Reply => ({
  status,
  body: { ok: false, error: { code, message: code } },
});

export function fakeGateway(routes: Routes) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    let reply = routes[`${method} ${url}`];
    if (reply === "network") throw new Error("offline");
    // A list is a sequence of answers; the last one stays.
    if (Array.isArray(reply)) reply = reply.length > 1 ? reply.shift() : reply[0];
    const status = reply ? (reply.status ?? 200) : 404;
    return new Response(JSON.stringify(reply?.body ?? {}), { status });
  };
  const sent = (method: string) => calls.filter((c) => c.method === method).map((c) => c.url);
  return { fetch, calls, sent };
}
