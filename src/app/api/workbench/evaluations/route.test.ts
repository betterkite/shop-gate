import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { enqueueEvaluation, getReport, saveSuite } from '@/lib/workbench/evaluations/store';
import { findCompletedTurns, sampleFromTurn } from '@/lib/workbench/evaluations/chat-samples';
import { GET as chatSamples } from './chat-samples/route';
import { POST as create } from './route';
import { PATCH as edit } from './[suiteId]/route';
import { POST as start } from './[suiteId]/runs/route';
import { GET as report } from './[suiteId]/runs/[runId]/route';

vi.mock('@/lib/workbench/access', async original => ({
  ...await original<typeof import('@/lib/workbench/access')>(), requireWorkbenchAccess: vi.fn(),
}));
vi.mock('@/lib/workbench/evaluations/store', () => ({ enqueueEvaluation: vi.fn(), getReport: vi.fn(), saveSuite: vi.fn() }));
vi.mock('@/lib/workbench/evaluations/chat-samples', () => ({ findCompletedTurns: vi.fn(), sampleFromTurn: vi.fn() }));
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
    const reportRequest = request('GET', undefined, 'workspace_id=team&actorId=another');
    expect((await report(reportRequest, run)).status).toBe(200);
    expect(getReport).toHaveBeenCalledWith('team', 'suite', 'run', scope.actorId);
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
  it('scopes turn search and opt-in context copy to the editor identity supplied by the session', async () => {
    const turnId = randomUUID();
    const base = 'workspace_id=team&actor_id=forged';
    await chatSamples(request('GET', undefined, base + '&q=库存'));
    expect(requireWorkbenchAccess).toHaveBeenLastCalledWith(expect.any(Headers), 'team', 'edit');
    expect(findCompletedTurns).toHaveBeenCalledWith(scope, '库存', 0);
    await chatSamples(request('GET', undefined, base + '&turn_id=' + turnId));
    expect(sampleFromTurn).toHaveBeenLastCalledWith(scope, turnId, false);
    await chatSamples(request('GET', undefined, base + '&turn_id=' + turnId + '&include_context=1'));
    expect(sampleFromTurn).toHaveBeenLastCalledWith(scope, turnId, true);
    vi.mocked(requireWorkbenchAccess).mockRejectedValueOnce(new WorkbenchProblem(403, '没有权限'));
    expect((await chatSamples(request('GET', undefined, base))).status).toBe(403);
    expect(findCompletedTurns).toHaveBeenCalledTimes(1);
  });
  it('rejects unscoped requests and spoofed actors and preserves workspace denials before storage or dispatch', async () => {
    for (const query of ['', 'workspace_id=team&workspace_id=other']) {
      expect((await report(request('GET', undefined, query), run)).ok).toBe(false);
    }
    const input = { revision: 1, candidateVersion: null, requestKey: randomUUID() };
    expect((await start(request('POST', { ...input, actorId: 'another' }), suite)).status).toBe(422);
    vi.mocked(requireWorkbenchAccess).mockRejectedValue(new WorkbenchProblem(403, '没有权限'));
    expect((await report(request('GET'), run)).status).toBe(403);
    expect((await start(request('POST', input), suite)).status).toBe(403);
    expect((await create(request('POST', definition))).status).toBe(403);
    expect(enqueueEvaluation).not.toHaveBeenCalled();
    expect(saveSuite).not.toHaveBeenCalled();
    expect(getReport).not.toHaveBeenCalled();
  });
});
