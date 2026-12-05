import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST as bind } from './route';
import { PATCH } from './[id]/route';
import { POST as invoke } from './[id]/[action]/route';

const f = vi.hoisted(() => ({
  requireWorkbenchAccess: vi.fn(), connectionDashboard: vi.fn(), bindConnection: vi.fn(), setConnectionEnabled: vi.fn(),
  deliverConnection: vi.fn(), readConnection: vi.fn(), discoverConnection: vi.fn(),
}));
vi.mock('@/lib/workbench/access', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/workbench/access')>(), requireWorkbenchAccess: f.requireWorkbenchAccess,
}));
vi.mock('@/lib/workbench/connections/store', () => f);
vi.mock('@/lib/workbench/connections/runtime', () => f);
const ctx = (action: string) => ({ params: Promise.resolve({ id: 'bound', action }) });
function request(method: string, body?: unknown, query = '?workspace_id=workspace') {
  return new Request('https://shopgate.invalid/api/workbench/connections' + query, {
    method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
}
beforeEach(() => {
  f.requireWorkbenchAccess.mockResolvedValue({ workspaceId: 'workspace', actorId: 'member', sessionId: 'session' });
});

describe('connection routes', () => {
  it('serves the scoped catalog envelope and requires an explicit single workspace', async () => {
    for (const query of ['', '?workspace_id=', '?workspace_id=a&workspace_id=b']) expect((await GET(request('GET', undefined, query))).status).toBe(400);
    expect(f.connectionDashboard).not.toHaveBeenCalled();
    f.connectionDashboard.mockResolvedValue({ connections: [], catalog: [], inbox: [], activity: [] });
    const result = await GET(request('GET'));
    expect(await result.json()).toEqual({ success: true, data: { connections: [], catalog: [], inbox: [], activity: [] } });
    expect(f.requireWorkbenchAccess).toHaveBeenCalledWith(expect.any(Headers), 'workspace', 'read');
    expect(result.headers.get('cache-control')).toMatch(/no-store/);
  });
  it('keeps read authorization ahead of pagination and rejects duplicate, empty or oversized positions', async () => {
    const { WorkbenchProblem } = await import('@/lib/workbench/access');
    f.requireWorkbenchAccess.mockRejectedValueOnce(new WorkbenchProblem(403, '权限不足'));
    expect((await GET(request('GET', undefined, '?workspace_id=workspace&inbox_cursor=!'))).status).toBe(403);
    for (const query of ['inbox_cursor=', 'activity_cursor=one&activity_cursor=two', 'inbox_cursor=invalid!',
      'activity_cursor=' + 'a'.repeat(2049)]) {
      expect((await GET(request('GET', undefined, '?workspace_id=workspace&' + query))).status).toBe(400);
    }
    expect(f.connectionDashboard).not.toHaveBeenCalled();
  });
  it('binds only catalog ids, disables by scoped id and refuses injected configuration', async () => {
    expect((await bind(request('POST', { catalog_id: 'inventory', endpointRef: 'HOME' }))).status).toBe(422);
    expect(f.bindConnection).not.toHaveBeenCalled();
    expect((await bind(request('POST', { catalog_id: 'inventory' }))).status).toBe(200);
    expect(f.bindConnection).toHaveBeenCalledWith('workspace', 'member', 'inventory', undefined);
    expect((await PATCH(request('PATCH', { enabled: false }), ctx(''))).status).toBe(200);
    expect(f.setConnectionEnabled).toHaveBeenCalledWith('workspace', 'bound', false, 'member');
    expect(f.requireWorkbenchAccess).toHaveBeenCalledWith(expect.any(Headers), 'workspace', 'edit');
  });
  it.each(['read', 'discover', 'deliver'])('checks permission before dispatching %s', async action => {
    const { WorkbenchProblem } = await import('@/lib/workbench/access');
    f.requireWorkbenchAccess.mockRejectedValueOnce(new WorkbenchProblem(403, '权限不足'));
    const payload = { operation_id: 'id', ...(action === 'read' ? { input: '商品' } : action === 'deliver' ? { text: '消息' } : {}) };
    expect((await invoke(request('POST', payload), ctx(action))).status).toBe(403);
    const fn = action === 'read' ? f.readConnection : action === 'deliver' ? f.deliverConnection : f.discoverConnection;
    expect(fn).not.toHaveBeenCalled();
    expect((await invoke(request('POST', { ...payload, url: 'https://unbound.invalid' }), ctx(action))).status).toBe(422);
    await invoke(request('POST', payload), ctx(action));
    expect(f.requireWorkbenchAccess).toHaveBeenCalledWith(expect.any(Headers), 'workspace', action === 'deliver' ? 'deliver' : 'run');
    expect(fn).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'workspace', actorId: 'member', connectionId: 'bound', operationId: 'id' }));
  });
  it('rejects cross-origin mutations and oversized payloads', async () => {
    const cross = request('POST', { catalog_id: 'inbox' });
    cross.headers.set('origin', 'https://other.invalid');
    expect((await bind(cross)).status).toBe(403);
    expect((await invoke(request('POST', { operation_id: 'id', text: 'x'.repeat(65536) }), ctx('deliver'))).status).toBe(413);
    expect(f.deliverConnection).not.toHaveBeenCalled();
  });
});
