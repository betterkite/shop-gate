import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEEPSEEK_MODEL_ID, LOCAL_QWEN_MODEL_ID } from '@/lib/constants/models';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { configurationSnapshot } from '@/lib/workbench/agents/configuration';
import { AgentStudioError, type AgentDefinition } from '@/lib/workbench/agents/contracts';
import { createAgent, getDraft, resolveAgentRelease, updateAgent } from '@/lib/workbench/agents/registry';
import { GET as download, POST as apply } from './[agentId]/configuration/route';
import { POST as upload } from './import/route';

vi.mock('@/lib/workbench/access', async (original) => ({
  ...(await original<typeof import('@/lib/workbench/access')>()),
  requireWorkbenchAccess: vi.fn(),
}));
vi.mock('@/lib/workbench/agents/registry', () => ({
  createAgent: vi.fn(),
  getDraft: vi.fn(),
  resolveAgentRelease: vi.fn(),
  updateAgent: vi.fn(),
}));

const scope = { workspaceId: 'one-team', actorId: 'actor', sessionId: 'session' };
const definition: AgentDefinition = {
  name: '查证',
  purpose: '查资料',
  prompt: '标注出处',
  capabilities: ['search_web'],
  model: LOCAL_QWEN_MODEL_ID,
  stages: { acceptance: { model: DEEPSEEK_MODEL_ID, retries: 1 } },
  maxTurns: 2,
};
const draft = { id: 'agent', definition, revision: 4, latestVersion: 2 };
const release = {
  agentId: draft.id,
  workspaceId: scope.workspaceId,
  version: 1,
  draftRevision: 1,
  definition: { ...definition, name: '初版' },
  publishedAt: new Date(),
};
const params = { params: Promise.resolve({ agentId: draft.id }) };
function req(body?: unknown, query = '') {
  return new Request('https://fixture.invalid/?workspace_id=one-team' + query, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('workspace configuration transfer', () => {
  beforeEach(() => {
    vi.mocked(requireWorkbenchAccess).mockResolvedValue(scope);
    vi.mocked(getDraft).mockResolvedValue(draft);
    vi.mocked(resolveAgentRelease).mockResolvedValue(release);
    vi.mocked(createAgent).mockResolvedValue({ ...draft, id: 'new-agent', revision: 1, latestVersion: 0 });
  });

  it('exports the selected snapshot and imports it into a fresh draft under the authenticated scope', async () => {
    const result = await download(req(undefined, '&version=1'), params);
    expect(result.status).toBe(200);
    const configuration = await result.json();
    expect(result.headers.get('Content-Disposition')).toContain('agent-agent-v1.json');
    expect(configuration).toEqual(configurationSnapshot(release.definition));
    expect(resolveAgentRelease).toHaveBeenCalledWith(scope.workspaceId, draft.id, 1);
    expect((await upload(req(configuration))).status).toBe(200);
    expect(createAgent).toHaveBeenCalledWith(scope, release.definition);
    expect((await upload(req({ ...configuration, schemaVersion: 2 }))).status).toBe(422);
    expect((await upload(req({ ...configuration, actorId: 'other' }))).status).toBe(422);
    expect(createAgent).toHaveBeenCalledOnce();
  });

  it('copies only the observed draft or requested immutable release and rejects stale drafts', async () => {
    expect((await apply(req({ action: 'copy', revision: 3 }), params)).status).toBe(409);
    expect(createAgent).not.toHaveBeenCalled();
    await apply(req({ action: 'copy', revision: 4 }), params);
    expect(createAgent).toHaveBeenLastCalledWith(scope, { ...definition, name: '查证（副本）' });
    await apply(req({ action: 'copy', version: 1 }), params);
    expect(createAgent).toHaveBeenLastCalledWith(scope, { ...release.definition, name: '初版（副本）' });
  });

  it('restores a scoped release through the existing revision fence and leaves publication explicit', async () => {
    const restore = () => apply(req({ action: 'restore', version: 1, revision: 4 }), params);
    expect((await restore()).status).toBe(200);
    expect(updateAgent).toHaveBeenCalledWith(scope.workspaceId, draft.id, 4, release.definition);
    vi.mocked(updateAgent).mockRejectedValueOnce(new AgentStudioError(409, '草稿已更新'));
    expect((await restore()).status).toBe(409);
    vi.mocked(requireWorkbenchAccess).mockRejectedValueOnce(new WorkbenchProblem(403, '只读'));
    expect((await restore()).status).toBe(403);
    expect(updateAgent).toHaveBeenCalledTimes(2);
    expect(requireWorkbenchAccess).toHaveBeenLastCalledWith(expect.any(Headers), scope.workspaceId, 'edit');
  });
});
