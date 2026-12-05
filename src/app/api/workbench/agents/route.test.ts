import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { limits } from '@/lib/workbench/agents/contracts';
import { createAgent, listAgentReleases, publishAgent, updateAgent } from '@/lib/workbench/agents/registry';
import { executeAgentRelease, resolveAgentRelease } from '@/lib/workbench/agents/runtime';
import { POST as create } from './route';
import { GET as options } from './releases/route';
import { PATCH as save } from './[agentId]/route';
import { POST as publish } from './[agentId]/releases/route';
import { POST as test } from './[agentId]/releases/[version]/test/route';

vi.mock('@/lib/workbench/access', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/workbench/access')>(), requireWorkbenchAccess: vi.fn(),
}));
vi.mock('@/lib/workbench/agents/registry', () => ({
  createAgent: vi.fn(), listAgentReleases: vi.fn(), publishAgent: vi.fn(), updateAgent: vi.fn(),
}));
vi.mock('@/lib/workbench/agents/runtime', () => ({ resolveAgentRelease: vi.fn(), executeAgentRelease: vi.fn() }));

const scope = { actorId: 'server-actor', sessionId: 'server-session', workspaceId: 'team' };
const definition = { name: '答疑', purpose: '核对', prompt: '依据材料', maxTurns: 2, model: PI_AGENT_DEFAULT_MODEL, capabilities: [] };
const agent = { params: Promise.resolve({ agentId: 'same-id' }) };
const release = { params: Promise.resolve({ agentId: 'same-id', version: '1' }) };
function request(body?: unknown, query = 'workspace_id=team', method = 'POST') {
  return new Request('https://shop.invalid/api/workbench/agents?' + query, body === undefined ? undefined
    : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

describe('agent studio API entry points', () => {
  beforeEach(() => { vi.mocked(requireWorkbenchAccess).mockResolvedValue(scope); });
  it('requires exactly one explicit workspace and never takes identity from the body', async () => {
    for (const query of ['', 'workspace_id=team&workspace_id=other']) expect((await options(request(undefined, query))).ok).toBe(false);
    expect(requireWorkbenchAccess).not.toHaveBeenCalled();
    for (const extra of [{ actorId: 'another' }, { workspace_id: 'other' }]) {
      expect((await create(request({ ...definition, ...extra }))).ok).toBe(false);
    }
    expect(createAgent).not.toHaveBeenCalled();
    expect((await create(request(definition))).ok).toBe(true);
    expect(createAgent).toHaveBeenCalledWith(scope, definition);
    expect(requireWorkbenchAccess).toHaveBeenLastCalledWith(expect.any(Headers), 'team', 'edit');
  });
  it('carries the observed draft revision through save and publish and preserves denials', async () => {
    expect((await save(request({ definition, revision: 3 }, undefined, 'PATCH'), agent)).ok).toBe(true);
    expect(updateAgent).toHaveBeenCalledWith('team', 'same-id', 3, definition);
    expect((await publish(request({ revision: 4 }), agent)).ok).toBe(true);
    expect(publishAgent).toHaveBeenCalledWith(scope, 'same-id', 4);
    vi.mocked(requireWorkbenchAccess).mockRejectedValueOnce(new WorkbenchProblem(403, '此空间只读'));
    expect((await publish(request({ revision: 4 }), agent)).status).toBe(403);
    expect(publishAgent).toHaveBeenCalledTimes(1);
  });
  it('returns workspace-bound human-readable release choices and continuation offset', async () => {
    vi.mocked(listAgentReleases).mockResolvedValue(Array.from({ length: 31 }, (_, i) => ({
      agentId: 'same-id', version: i + 1, name: '答疑', label: '答疑 · v' + (i + 1),
    })));
    const response = await options(request(undefined, 'workspace_id=team&offset=30'));
    const page = await response.json();
    expect(page).toMatchObject({ workspace_id: 'team', nextOffset: 60 });
    expect(page.releases).toHaveLength(30);
    expect(page.releases[0]).toEqual({ agentId: 'same-id', version: 1, name: '答疑', label: '答疑 · v1' });
    expect(requireWorkbenchAccess).toHaveBeenCalledWith(expect.any(Headers), 'team', 'read');
  });
  it('previews exact released input without dispatch, and passes only authenticated scope to execution', async () => {
    vi.mocked(resolveAgentRelease).mockResolvedValue({ workspaceId: 'team', agentId: 'same-id', version: 1,
      definition, publishedAt: new Date(), draftRevision: 1 });
    const input = { instruction: '说明', context: '甲' };
    const preview = await test(request({ mode: 'preview', ...input }), release);
    expect((await preview.json()).preview).toMatchObject({ model: PI_AGENT_DEFAULT_MODEL, maxTurns: 2, capabilities: [] });
    expect(executeAgentRelease).not.toHaveBeenCalled();
    expect((await test(request({ mode: 'run', ...input }), release)).ok).toBe(false);
    expect((await test(request({ mode: 'run', operationId: 'op', ...input, context: '甲'.repeat(limits.context + 1) }), release)).ok).toBe(false);
    expect((await test(request({ mode: 'run', operationId: 'op', ...input, skillTrial: { runId:'other',ordinal:1 } }), release)).ok).toBe(false);
    expect(executeAgentRelease).not.toHaveBeenCalled();
    vi.mocked(executeAgentRelease).mockResolvedValue({ text: '已核对' });
    expect(await (await test(request({ mode: 'run', operationId: 'op', ...input }), release)).json()).toEqual({ workspace_id: 'team', text: '已核对' });
    expect(executeAgentRelease).toHaveBeenCalledWith(expect.objectContaining({ ...input, actorId: scope.actorId, workspaceId: 'team',
      agentId: 'same-id', version: 1, operationId: 'op' }));
    expect(requireWorkbenchAccess).toHaveBeenLastCalledWith(expect.any(Headers), 'team', 'run');
  });
});
