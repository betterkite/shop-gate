import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { enqueueEvaluation, getReport, saveSuite } from '@/lib/workbench/evaluations/store';
import { POST as create } from './route';
import { PATCH as edit } from './[suiteId]/route';
import { POST as start } from './[suiteId]/runs/route';
import { GET as report } from './[suiteId]/runs/[runId]/route';

vi.mock('@/lib/workbench/access', async original => ({
  ...await original<typeof import('@/lib/workbench/access')>(), requireWorkbenchAccess: vi.fn(),
}));
vi.mock('@/lib/workbench/evaluations/store', () => ({ enqueueEvaluation: vi.fn(), getReport: vi.fn(), saveSuite: vi.fn() }));
const scope = { workspaceId: 'team', actorId: 'registered-actor', sessionId: 'session' };
const suite = { params: Promise.resolve({ suiteId: 'suite' }) };
const run = { params: Promise.resolve({ suiteId: 'suite', runId: 'run' }) };
const definition = { name: '补货检查', agentId: 'agent', baselineVersion: 3,
  cases: [{ title: '需求', instruction: '核对', context: '', checks: [{ kind: 'contains', value: '甲' }] }] };
function request(method: string, body?: unknown, query = 'workspace_id=team') {
  return new Request('https://fixture.invalid/api/workbench/evaluations?' + query,
    { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
}
describe('evaluation endpoints', () => {
  beforeEach(() => { vi.mocked(requireWorkbenchAccess).mockResolvedValue(scope); });
  it('uses read for reports, edit for creating or changing a suite, and run for dispatch', async () => {
    expect((await report(request('GET'), run)).status).toBe(200);
    expect(getReport).toHaveBeenCalledWith('team', 'suite', 'run');
    expect(requireWorkbenchAccess).toHaveBeenLastCalledWith(expect.any(Headers), 'team', 'read');
    expect((await create(request('POST', definition))).status).toBe(200);
    expect(requireWorkbenchAccess).toHaveBeenLastCalledWith(expect.any(Headers), 'team', 'edit');
    expect((await edit(request('PATCH', { revision: 1, definition }), suite)).status).toBe(200);
    expect(saveSuite).toHaveBeenLastCalledWith('team', definition, { revision: 1, id: 'suite' });
    const input = { revision: 1, candidateVersion: 4, requestKey: randomUUID() };
    expect((await start(request('POST', input), suite)).status).toBe(200);
    expect(requireWorkbenchAccess).toHaveBeenLastCalledWith(expect.any(Headers), 'team', 'run');
    expect(enqueueEvaluation).toHaveBeenCalledWith(scope, 'suite', input);
  });
  it('rejects unscoped requests and spoofed actors and preserves workspace denials before storage or dispatch', async () => {
    for (const query of ['', 'workspace_id=team&workspace_id=other']) {
      expect((await report(request('GET', undefined, query), run)).ok).toBe(false);
    }
    const input = { revision: 1, candidateVersion: null, requestKey: randomUUID() };
    expect((await start(request('POST', { ...input, actorId: 'another' }), suite)).status).toBe(422);
    vi.mocked(requireWorkbenchAccess).mockRejectedValue(new WorkbenchProblem(403, '没有权限'));
    expect((await start(request('POST', input), suite)).status).toBe(403);
    expect((await create(request('POST', definition))).status).toBe(403);
    expect(enqueueEvaluation).not.toHaveBeenCalled();
    expect(saveSuite).not.toHaveBeenCalled();
    expect(getReport).not.toHaveBeenCalled();
  });
});
