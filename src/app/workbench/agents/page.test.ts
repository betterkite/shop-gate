import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { recheckWorkbenchActor, requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { getDraft, listAgents, listAgentReleases, resolveAgentRelease } from '@/lib/workbench/agents/registry';
import Page from './page';

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', async importOriginal => ({ ...await importOriginal<typeof import('next/navigation')>(), useRouter: () => ({}) }));
vi.mock('@/lib/workbench/access', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/workbench/access')>(), recheckWorkbenchActor: vi.fn(), requireWorkbenchAccess: vi.fn(),
}));
vi.mock('@/lib/workbench/agents/registry', () => ({
  getDraft: vi.fn(), listAgents: vi.fn(), listAgentReleases: vi.fn(), resolveAgentRelease: vi.fn(),
}));

describe('agent studio page', () => {
  const definition = { name: '补货助手', purpose: '核对库存', prompt: '引用表格', model: PI_AGENT_DEFAULT_MODEL, maxTurns: 2, capabilities: [] };
  const draft = { id: 'agent-1', definition, revision: 3, latestVersion: 2 };
  const workspaceId = 'team';
  const params = { workspace_id: workspaceId, agent_id: draft.id };
  beforeEach(() => {
    vi.mocked(requireWorkbenchAccess).mockResolvedValue({ actorId: 'actor', workspaceId, sessionId: 'session' });
    vi.mocked(recheckWorkbenchActor).mockResolvedValue(undefined);
    vi.mocked(getDraft).mockResolvedValue(draft);
    vi.mocked(listAgents).mockResolvedValue([draft]);
    vi.mocked(listAgentReleases).mockResolvedValue([2, 1].map(version => ({ agentId: draft.id, version,
      name: definition.name, label: definition.name + ' · v' + version })));
    vi.mocked(resolveAgentRelease).mockImplementation(async (workspaceId, agentId, version) => ({
      workspaceId, agentId, version, draftRevision: version, publishedAt: new Date(),
      definition: { ...definition, prompt: version === 1 ? '说明来由' : definition.prompt },
    }));
  });
  it('renders a scoped shared registry with editable draft fields and a release entry point', async () => {
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }));
    expect(html).toContain('共享工作空间');
    expect(html).toContain('系统提示词');
    expect(html).toContain('检索工作空间知识库');
    expect(html).toContain('发布此草稿');
    for (const link of html.matchAll(/href="([^"]+)"/g)) expect(link[1]).toContain('workspace_id=team');
  });
  it('compares two pinned snapshots and offers preview and real tests only to permitted actors', async () => {
    const searchParams = Promise.resolve({ ...params, version: '2', compare: '1' });
    const html = renderToStaticMarkup(await Page({ searchParams }));
    expect(html).toContain('v1 → v2 的变更');
    expect(html).toContain('说明来由');
    expect(html).toContain('引用表格');
    expect(html).toContain('预览模型输入');
    expect(html).toContain('调用模型测试');
    vi.mocked(recheckWorkbenchActor).mockRejectedValue(new WorkbenchProblem(403, '只读'));
    const viewer = renderToStaticMarkup(await Page({ searchParams }));
    expect(viewer).toContain('v1 → v2 的变更');
    expect(viewer).not.toContain('调用模型测试');
    expect(viewer).not.toContain('新建智能体');
  });
});
