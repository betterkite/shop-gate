import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { modelName } from '@/lib/workbench/agents/catalog';
import { deployedModels } from '@/lib/workbench/agents/deployed-models';
import { requireWorkbenchAccess, recheckWorkbenchActor, workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { AgentStudioError, capabilityLabels, pageSize, stageLabels, versionNumber, type AgentDefinition } from '@/lib/workbench/agents/contracts';
import { pageOf, pageOffset } from '@/lib/workbench/agents/http';
import { getDraft, listAgents, listAgentReleases, resolveAgentRelease } from '@/lib/workbench/agents/registry';
import { newAgentDefaults } from '@/lib/workbench/model-defaults/store';
import { compressionLabels } from '@/lib/workbench/model-defaults/contracts';
import { agentTemplate } from '@/lib/workbench/agents/templates';
import { stageRoutes, tokenBudget } from '@/lib/workbench/agents/stages';
import { ConfigurationActions } from './configuration-actions';
import { Editor } from './editor';
import { TestPanel } from './test-panel';

export const metadata = { title: '智能体工作室 · Shop Gate' };
type Query = { workspace_id?: string; agent_id?: string; version?: string; compare?: string; offset?: string; history_offset?: string; create?: string; template?: string };
const panel = 'rounded-xl border bg-card p-5 shadow-sm';
const button = 'inline-flex items-center rounded-lg border px-3 py-2 text-sm font-medium hover:bg-accent';
const fields: Record<keyof AgentDefinition, string> = {
  documentBindings: '绑定的本地资料版本', readConnections: '可读取的数据源', skills: '固定技能版本', modelConnections: '固定模型连接',
  compression: '上下文压缩策略', name: '名称', purpose: '用途', prompt: '系统提示词', model: '模型', maxTurns: '轮次上限', capabilities: '工具权限', stages: '阶段模型', budget: '运行预算',
};

function values(definition: AgentDefinition) {
  const budget = tokenBudget(definition);
  return { ...definition,
    compression: compressionLabels[definition.compression ?? 'off'],
    documentBindings: definition.documentBindings?.map(p => p.id + ' · v' + p.version).sort().join('\n') || '无',
    skills: definition.skills?.map(p => p.id + ' · v' + p.version + ' · ' + p.digest).join('\n') || '无',
    modelConnections: definition.modelConnections?.map(p => p.model + ' · ' + p.id + ' · r' + p.revision).join('\n') || '无',
    stages: stageRoutes(definition).map(route => `${stageLabels[route.stage]} · ${modelName(route.model)} · 备用 ${route.fallback ? modelName(route.fallback) : '无'} · 主模型重试 ${route.retries} 次 · 温度 ${route.temperature ?? '默认'} · 思考 ${route.reasoningEffort ?? '默认'} · 阶段输出 ${route.maxOutputTokens ?? '按剩余预算'}`).join('\n'),
    budget: `输入 ${budget.inputTokens} / 输出 ${budget.outputTokens} Token · ${definition.budget?.maxCostCents === undefined ? '金额不限' : definition.budget.maxCostCents + ' 分/轮'}`, model: modelName(definition.model), maxTurns: `${definition.maxTurns} 轮`,
    capabilities: [...definition.capabilities].sort().map(key => capabilityLabels[key]).join('、') || '无' };
}

async function can(workspaceId: string, actorId: string, mode: 'edit' | 'run') {
  try { await recheckWorkbenchActor(workspaceId, actorId, mode); return true; }
  catch (error) { if (error instanceof WorkbenchProblem && error.status === 403) return false; throw error; }
}

async function studio(query: Query, workspaceId: string, actorId: string) {
  function href(params: Omit<Query, 'workspace_id'> = {}) {
    return '/workbench/agents?' + new URLSearchParams({ workspace_id: workspaceId, ...params });
  }
  const offset = pageOffset(query.offset ?? null);
  const [rows, editable, runnable] = await Promise.all([
    listAgents(workspaceId, offset), can(workspaceId, actorId, 'edit'), can(workspaceId, actorId, 'run'),
  ]);
  const agents = pageOf(rows, offset);
  const creating = query.create === '1' && editable;
  const draft = creating ? undefined : query.agent_id ? await getDraft(workspaceId, query.agent_id) : agents.items[0];
  const defaults = !draft && editable ? await newAgentDefaults({ workspaceId, actorId }) : undefined;
  const active = draft ? { agent_id: draft.id, offset: String(offset) } : {};
  const historyOffset = pageOffset(query.history_offset ?? null);
  const version = query.version ? versionNumber.parse(Number(query.version)) : undefined;
  const compare = query.compare ? versionNumber.parse(Number(query.compare)) : undefined;
  const [history, release, previous] = await Promise.all([
    version && draft ? listAgentReleases(workspaceId, draft.id, historyOffset, pageSize + 1) : [],
    version && draft ? resolveAgentRelease(workspaceId, draft.id, version) : undefined,
    version && draft && compare ? resolveAgentRelease(workspaceId, draft.id, compare) : undefined,
  ]);
  const versions = pageOf(history, historyOffset);
  const current = release && values(release.definition);
  const earlier = previous && values(previous.definition);
  const visibleFields = (Object.keys(fields) as Array<keyof typeof fields>).filter(key => !earlier || earlier[key] !== current?.[key]);
  return <div className="mx-auto w-full max-w-7xl space-y-5 px-4 py-6 sm:px-6">
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div><h1 className="text-2xl font-semibold tracking-tight">智能体工作室</h1>
        <p className="mt-1 text-sm text-muted-foreground">{workspaceId.startsWith('account:') ? '个人工作空间 · 智能体仅自己可见' : '共享工作空间 · 成员按权限查看、编辑和运行'}</p></div>
      {editable && <div className="flex flex-wrap gap-2"><Link className={button} href={href({ create: '1', template: 'temu-operations' })}>从 Temu 运营模板新建</Link>
        <Link className={button} href={href({ create: '1', template: 'temu-product-images' })}>从商品图模板新建</Link>
        <Link className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground" href={href({ create: '1' })}>新建智能体</Link></div>}
    </header>
    <div className="grid items-start gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
      <aside className={panel} aria-label="智能体目录"><h2 className="mb-3 font-semibold">智能体目录</h2>
        {agents.items.length === 0 && <p className="text-sm text-muted-foreground">此空间暂无智能体。</p>}
        <nav className="space-y-1">{agents.items.map(agent => <Link key={agent.id} aria-current={draft?.id === agent.id ? 'page' : undefined}
          className={'block rounded-lg px-3 py-2 ' + (agent.id === draft?.id ? 'bg-accent text-accent-foreground' : 'hover:bg-muted')}
          href={href({ agent_id: agent.id, offset: String(offset) })}>
          <span className="block break-words text-sm font-semibold">{agent.definition.name}</span>
          <span className="text-xs text-muted-foreground">{agent.latestVersion ? '最新 v' + agent.latestVersion : '尚未发布'}</span>
        </Link>)}</nav>
        <div className="mt-3 flex gap-3 text-sm text-primary">
          {offset > 0 && <Link href={href({ offset: String(Math.max(0, offset - pageSize)) })}>上一页</Link>}
          {agents.nextOffset !== null && <Link href={href({ offset: String(agents.nextOffset) })}>下一页</Link>}
        </div>
      </aside>
      <div className="min-w-0 space-y-4">
        {(draft || editable) && <section className={panel}>
          <h2 className="break-words text-xl font-semibold">{draft?.definition.name ?? '新建智能体'}</h2>
          {draft && <nav aria-label="智能体详情" className="my-4 flex gap-4 border-b pb-2 text-sm">
            <Link className={!release ? 'font-semibold text-primary' : ''} href={href(active)}>草稿</Link>
            {draft.latestVersion > 0 && <Link className={release ? 'font-semibold text-primary' : ''}
              href={href({ ...active, version: String(draft.latestVersion) })}>发布版本与测试</Link>}
          </nav>}
          {!release && <div className="mt-4"><Editor key={workspaceId + ':' + (draft?.id ?? query.template ?? 'new') + ':' + draft?.revision}
            workspaceId={workspaceId} draft={draft} editable={editable} models={deployedModels()} defaults={defaults}
            template={creating ? agentTemplate(query.template) : undefined} /></div>}
          {release && draft && current && <>
            <div className="flex flex-wrap gap-2" aria-label="发布历史">
              {versions.items.map(item => <Link key={item.version} href={href({ ...active, version: String(item.version), history_offset: String(historyOffset) })}
                className={button + (version === item.version ? ' bg-accent text-accent-foreground' : '')}>{item.label}</Link>)}
              {historyOffset > 0 && <Link className={button} href={href({ ...active, version: String(version), history_offset: String(Math.max(0, historyOffset - pageSize)) })}>较新版本</Link>}
              {versions.nextOffset !== null && <Link className={button} href={href({ ...active, version: String(version), history_offset: String(versions.nextOffset) })}>较早版本</Link>}
            </div>
            {draft.latestVersion > 1 && <form className="my-4 flex flex-wrap items-end gap-2 text-sm" action="/workbench/agents" method="get">
              <input type="hidden" name="workspace_id" value={workspaceId} /><input type="hidden" name="agent_id" value={draft.id} />
              <input type="hidden" name="version" value={release.version} />
              <label>将 v{release.version} 与此版本比较 <input name="compare" type="number" min={1} max={draft.latestVersion}
                key={String(version) + '-' + compare} defaultValue={compare ?? (release.version > 1 ? release.version - 1 : 2)}
                className="w-20 rounded-lg border bg-background px-2 py-2" required /></label>
              <button className={button}>比较版本</button>
              {previous && <Link className={button} href={href({ ...active, version: String(release.version) })}>查看完整版本</Link>}
            </form>}
            <h3 className="mt-5 font-semibold">{previous ? `v${previous.version} → v${release.version} 的变更` : `v${release.version} 发布配置`}</h3>
            {visibleFields.length === 0 && <p className="mt-2 text-sm text-muted-foreground">两个版本的配置相同。</p>}
            <dl className="mt-2 divide-y">{visibleFields.map(key => <div key={key} className="py-3 text-sm">
              <dt className="font-medium text-muted-foreground">{fields[key]}</dt>
              <dd className={'mt-1 grid gap-3 ' + (previous ? 'sm:grid-cols-2' : '')}>
                {earlier && <div className="rounded-lg bg-muted p-2"><span className="text-xs text-muted-foreground">v{previous!.version}</span>
                  <p className="whitespace-pre-wrap break-words">{earlier[key]}</p></div>}
                <div className={earlier ? 'rounded-lg bg-accent p-2' : ''}>{earlier && <span className="text-xs">v{release.version}</span>}
                  <p className="whitespace-pre-wrap break-words">{current[key]}</p></div>
              </dd></div>)}</dl>
          </>}
          <ConfigurationActions key={[draft?.id, draft?.revision, release?.version].join(':')} workspaceId={workspaceId} editable={editable}
            source={draft ? { id: draft.id, revision: draft.revision, version: release?.version, definition: release?.definition ?? draft.definition } : undefined} />
        </section>}
        {release && runnable && <TestPanel key={workspaceId + ':' + release.agentId + ':' + release.version}
          workspaceId={workspaceId} actorId={actorId} agentId={release.agentId} version={release.version} />}
      </div>
    </div>
  </div>;
}

export default async function Page({ searchParams }: { searchParams: Promise<Query> }) {
  const params = await searchParams;
  let workspaceId: string;
  try {
    const scope = await requireWorkbenchAccess(await headers(), params.workspace_id, 'read');
    workspaceId = scope.workspaceId;
    if (params.workspace_id) return await studio(params, workspaceId, scope.actorId);
  } catch (error) {
    const response = workbenchError(error instanceof AgentStudioError ? new WorkbenchProblem(error.status, error.message) : error);
    const { message } = await response.json();
    return <p role="alert" className="m-6 rounded-lg border bg-card p-4">{message}</p>;
  }
  redirect('/workbench/agents?' + new URLSearchParams({ ...params, workspace_id: workspaceId }));
}
