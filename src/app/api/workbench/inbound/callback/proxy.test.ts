import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { proxy } from '@/proxy';
import { encryptedEvent, feishu, feishuEvent } from '@/lib/workbench/inbound/__fixtures__/callbacks';
import { POST } from './[id]/route';

const fixture = vi.hoisted(() => ({ getSession: vi.fn(), read: vi.fn(), write: vi.fn() }));
vi.mock('@/lib/auth/access', () => ({ getAuthSession: fixture.getSession }));
vi.mock('@/lib/db/client', () => ({ prisma: { $queryRaw: fixture.read, $executeRaw: fixture.write } }));
vi.mock('@/lib/crypto', () => ({ decrypt: (value: string) => value }));

const id = '2bba1234-fc95-4e71-a1fe-a09a3ced01b1';
const api = 'http://localhost/api/workbench/inbound';
const url = api + '/callback/' + id;
beforeEach(() => {
  vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
  fixture.getSession.mockResolvedValue(null);
  fixture.read.mockResolvedValue([
    {
      id,
      workspaceId: 'team',
      provider: 'feishu',
      appId: feishu.appId,
      tenantId: feishu.tenantId,
      sealedKeys: JSON.stringify(feishu.keys),
      revision: 1,
    },
  ]);
  fixture.write.mockResolvedValue(1);
});
afterEach(() => vi.unstubAllEnvs());

async function dispatch(req: NextRequest) {
  const next = await proxy(req);
  if (next.headers.get('x-middleware-next') !== '1') return next;
  return POST(req, { params: Promise.resolve({ id }) });
}
it('reaches native verification through the login proxy with an untouched encrypted body and no session', async () => {
  const { headers, raw } = encryptedEvent({
    type: 'url_verification',
    token: feishu.keys.token,
    challenge: 'native-probe',
  });
  const res = await dispatch(new NextRequest(url, { method: 'POST', headers, body: raw }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ challenge: 'native-probe' });
  expect(fixture.getSession).not.toHaveBeenCalled();
});

it('returns the service signature denial for an anonymous native event with a bad or missing signature', async () => {
  const { headers, raw } = encryptedEvent(feishuEvent());
  headers.set('x-lark-signature', '0'.repeat(64));
  for (const received of [headers, new Headers()]) {
    const res = await dispatch(new NextRequest(url, { method: 'POST', headers: received, body: raw }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ success: false, message: '渠道来源验证失败。' });
  }
  expect(fixture.write).not.toHaveBeenCalled();
  expect(fixture.getSession).not.toHaveBeenCalled();
});

it('retains session authentication on configuration, sibling URLs and other methods', async () => {
  for (const req of [
    new NextRequest(api),
    new NextRequest(url + '/config', { method: 'POST' }),
    new NextRequest(url, { method: 'PATCH' }),
  ])
    expect((await proxy(req)).status).toBe(401);
});
