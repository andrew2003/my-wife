/**
 * The service worker that web push subscribes through. It takes over at once and does nothing
 * else: what a push shows is not decided yet, and it carries no user-facing text.
 */
const WORKER = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
`;

export function GET() {
  return new Response(WORKER, {
    headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" },
  });
}
