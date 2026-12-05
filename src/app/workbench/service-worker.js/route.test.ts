import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { GET } from './route';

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
