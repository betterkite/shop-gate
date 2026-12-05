const offlinePage = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>工作台暂时离线 · Shop Gate</title><style>
:root{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif}body{margin:0;min-height:100svh;display:grid;place-items:center}
main{max-width:30rem;padding:2rem}h1{font-size:1.5rem}a{display:inline-block;padding:.6rem 1rem;border:1px solid currentColor;border-radius:.5rem;color:inherit}
</style></head><body><main><h1>工作台暂时无法连接</h1><p>请检查网络，恢复连接后重新打开当前页面。</p>
<a href="">重试连接</a></main></body></html>`;

// Only ordinary top-level workbench navigations get the static fallback. API
// responses, RSC payloads, submitted requests and downloads remain browser-owned.
const worker = `
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
async function deviceAction(action, endpoint, ids) {
  const response = await fetch('/api/workbench/device-notifications', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, endpoint, ids })
  });
  return response.ok ? response.json() : null;
}
self.addEventListener('push', event => event.waitUntil((async () => {
  const sub = await self.registration.pushManager.getSubscription();
  if (!sub) return;
  const result = await deviceAction('pending', sub.endpoint);
  if (!result || !Array.isArray(result.items)) return;
  const shown = [];
  for (const item of result.items) {
    const url = new URL(item.url, self.location.origin);
    if (url.origin !== self.location.origin || !['/workbench/chat','/workbench/images'].includes(url.pathname)) continue;
    await self.registration.showNotification(item.title, {
      tag: 'shop-gate-task-' + item.id, data: { url: url.pathname + url.search }
    });
    shown.push(item.id);
  }
  if (shown.length) await deviceAction('ack', sub.endpoint, shown);
})()));
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/workbench/inbox', self.location.origin);
  if (url.origin === self.location.origin && url.pathname.startsWith('/workbench/')) {
    event.waitUntil(self.clients.openWindow(url.href));
  }
});
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.mode !== 'navigate' || request.destination !== 'document') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !(url.pathname === '/workbench' || url.pathname.startsWith('/workbench/'))) return;
  event.respondWith(fetch(request).catch(() => new Response(${JSON.stringify(offlinePage)}, {
    status: 503, headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff'
    }
  })));
});`;
export function GET() {
  return new Response(worker, {
    headers: {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Service-Worker-Allowed': '/workbench',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
