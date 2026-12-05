import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { GET } from './route';

describe('installed workbench notifications', () => {
  it('opens only a local task, reads it as the signed-in user, and acknowledges displayed items', async () => {
    const origin = 'https://store.example.invalid';
    const endpoint = 'https://fcm.googleapis.com/fcm/send/device';
    const url = '/workbench/chat?workspace_id=shop&chat_id=example';
    type PushEvent = { waitUntil(value: Promise<unknown>): void; notification?: { close(): void; data: { url: string } } };
    const handlers = new Map<string, (event: PushEvent) => void>();
    const show = vi.fn(), open = vi.fn();
    const request = vi.fn(async (_path: string, init: RequestInit) => {
      expect(init.credentials).toBe('same-origin');
      expect(init.cache).toBe('no-store');
      const data = JSON.parse(String(init.body));
      expect(data.endpoint).toBe(endpoint);
      if (data.action === 'ack') { expect(data.ids).toEqual(['1']); return Response.json({ accepted: true }); }
      return Response.json({ items: [{ id: '1', title: '助手需要你补充信息', url },
        { id: '2', title: '跳过', url: 'https://elsewhere.invalid/' }] });
    });
    runInNewContext(await GET().text(), { URL, fetch: request, self: { location: { origin },
      clients: { openWindow: open }, registration: { showNotification: show,
        pushManager: { getSubscription: async () => ({ endpoint }) } },
      addEventListener: (name: string, fn: (event: PushEvent) => void) => handlers.set(name, fn) } });
    let done: Promise<unknown> | undefined;
    const waitUntil = (p: Promise<unknown>) => { done = p; };
    handlers.get('push')!({ waitUntil }); await done;
    expect(show).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(show.mock.calls[0][1].data).toEqual({ url });
    const close = vi.fn();
    handlers.get('notificationclick')!({ waitUntil, notification: { close, data: { url } } });
    expect(open).toHaveBeenCalledWith(origin + url);
    handlers.get('notificationclick')!({ waitUntil, notification: { close, data: { url: 'https://elsewhere.invalid/' } } });
    expect(open).toHaveBeenCalledTimes(1);
  });
});

type RequestInfo = { url: string; method: string; mode: string; destination: string };
async function worker(fetcher: (request: RequestInfo) => Promise<Response>) {
  const response = GET();
  expect(response.headers.get('Service-Worker-Allowed')).toBe('/workbench');
  expect(response.headers.get('Content-Type')).toContain('text/javascript');
  let handle:
    | ((event: { request: RequestInfo; respondWith: (r: Promise<Response>) => void }) => void)
    | undefined;
  // Load only the repository-owned, fixed worker response in a fresh realm.
  const script = await response.text();
  runInNewContext(script, {
    self: {
      location: { origin: 'https://shop.test' },
      addEventListener(event: string, handler: typeof handle) {
        if (event === 'fetch') handle = handler;
      },
    },
    URL,
    Response,
    fetch: fetcher,
  });
  return (overrides: Partial<RequestInfo> = {}) => {
    let result: Promise<Response> | undefined;
    handle!({
      request: {
        url: 'https://shop.test/workbench/studio?id=private-example',
        method: 'GET',
        mode: 'navigate',
        destination: 'document',
        ...overrides,
      },
      respondWith: (r) => {
        result = r;
      },
    });
    return result;
  };
}
it('returns network authentication and error responses unchanged', async () => {
  const response = new Response(null, { status: 403 });
  const navigate = await worker(async () => response);
  expect(await navigate()).toBe(response);
});
it('uses a non-personal offline page only for document navigation after network failure', async () => {
  const navigate = await worker(async () => {
    throw new TypeError('offline');
  });
  const response = await navigate();
  expect(response?.status).toBe(503);
  expect(response?.headers.get('Cache-Control')).toBe('no-store');
  const html = await response!.text();
  expect(html).toContain('重试连接');
  expect(html).not.toContain('private-example');
  for (const override of [
    { method: 'POST' },
    { destination: 'iframe' },
    { mode: 'cors', destination: '' },
    { url: 'https://shop.test/api/workbench/studio/download' },
    { url: 'https://shop.test/workbenches' },
    { url: 'https://other.test/workbench' },
  ])
    expect(navigate(override)).toBeUndefined();
});
