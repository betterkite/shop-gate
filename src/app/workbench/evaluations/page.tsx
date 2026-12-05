import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { requireWorkbenchAccess, recheckWorkbenchActor, WorkbenchProblem, workbenchError } from '@/lib/workbench/access';
import { AgentStudioError, releaseLabel } from '@/lib/workbench/agents/contracts';
import { resolveAgentRelease } from '@/lib/workbench/agents/runtime';
import { pageOffset } from '@/lib/workbench/agents/http';
import { checkLabels, pageSize } from '@/lib/workbench/evaluations/contracts';
import { getReport, getSuite, listRuns, listSuites } from '@/lib/workbench/evaluations/store';
import { SkillTrialForm } from './skill-trial';
import { StartRun, SuiteEditor } from './forms';
import { RunReport } from './report';

export const metadata = { title: '智能体回归评测 · Shop Gate' };
type Query = { workspace_id?: string; suite_id?: string; run_id?: string; view?: string; offset?: string; history_offset?: string };
const panel = 'min-w-0 space-y-4 rounded-xl border bg-card p-5';
const link = 'text-sm font-medium text-primary hover:underline';
async function permitted(workspaceId: string, actorId: string, mode: 'edit' | 'run') {
  try { await recheckWorkbenchActor(workspaceId, actorId, mode); return true; }
  catch (error) { if (error instanceof WorkbenchProblem && error.status === 403) return false; throw error; }
}

async function workspace(query: Query, workspaceId: string, actorId: string) {
  const href = (parts: Omit<Query, 'workspace_id'> = {}) => '/workbench/evaluations?' + new URLSearchParams({ ...parts, workspace_id: workspaceId });
  const offset = pageOffset(query.offset ?? null);
  const historyOffset = pageOffset(query.history_offset ?? null);
  const [directory, edit, run] = await Promise.all([listSuites(workspaceId, offset), permitted(workspaceId, actorId, 'edit'), permitted(workspaceId, actorId, 'run')]);
  const create = (query.view === 'new' || query.view === 'from-chat') && edit;
  const selectedId = create ? undefined : query.suite_id ?? directory.items[0]?.id;
  const suite = selectedId && await getSuite(workspaceId, selectedId);
  const editing = edit && (create || query.view === 'edit' || !suite);
  const [release, history, report] = await Promise.all([
    suite ? resolveAgentRelease(workspaceId, suite.definition.agentId, suite.definition.baselineVersion) : undefined,
    suite && !editing ? listRuns(workspaceId, suite.id, historyOffset, edit ? actorId : undefined) : undefined,
    suite && !editing && query.run_id ? getReport(workspaceId, suite.id, query.run_id, actorId) : undefined,
  ]);
  const baseline = release && { agentId: release.agentId, version: release.version, name: release.definition.name, label: releaseLabel(release.definition.name, release.version) };
  return <div className="mx-auto max-w-7xl space-y-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-2xl font-semibold">智能体回归评测</h1><p className="mt-1 text-sm text-muted-foreground">用相同的样本和检查比较已发布版本。</p></div>
      {edit && <Link className={link} href={href({view:'from-chat'})+'#chat-samples'}>从我的对话创建样本</Link>}
      {edit && <Link className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground" href={href({view: 'new'})}>新建评测集</Link>}
    </header>
    <div className="grid items-start gap-4 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <aside className={panel}><h2 className="font-semibold">评测集</h2><nav className="space-y-1">{directory.items.map(item => <Link key={item.id}
        className={'block rounded-lg px-3 py-2 text-sm ' + (item.id === selectedId ? 'bg-accent' : 'hover:bg-muted')}
        href={href({suite_id: item.id, offset: String(offset)})}><strong className="block break-words">{item.name}</strong>
        <span className="text-xs text-muted-foreground">{item.caseCount} 个样本 · 修订 {item.revision}</span></Link>)}</nav>
        {!directory.items.length && <p className="text-sm text-muted-foreground">当前空间暂无评测集。</p>}
        <div className="flex gap-3">{offset > 0 && <Link className={link} href={href({offset: String(Math.max(0, offset - pageSize))})}>上一页</Link>}
          {directory.nextOffset !== null && <Link className={link} href={href({offset: String(directory.nextOffset)})}>下一页</Link>}</div>
      </aside>
      <div className="min-w-0 space-y-4">
        {editing && <section className={panel}><h2 className="text-lg font-semibold">{suite ? '编辑评测集' : '新建评测集'}</h2>
          <SuiteEditor fromChat={query.view === 'from-chat'} key={(suite && suite.id + ':' + suite.revision) || workspaceId} workspaceId={workspaceId} suite={suite || undefined} baseline={baseline} /></section>}
        {!editing && suite && baseline && <>
          <section className={panel}><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-lg font-semibold">{suite.definition.name}</h2>
            {edit && <Link className={link} href={href({suite_id: suite.id, view: 'edit'})}>编辑样本与版本</Link>}</div>
            <p className="text-sm">基准 · {baseline.label}　修订 {suite.revision}</p>
            <details className="text-sm"><summary className="cursor-pointer text-primary">查看 {suite.definition.cases.length} 个样本</summary>
              {suite.definition.cases.map((sample, i) => <div key={i} className="mt-3 border-t pt-2"><strong>{sample.title}</strong>
                <p className="whitespace-pre-wrap break-words">{sample.instruction}</p>{sample.context && <p className="whitespace-pre-wrap break-words text-muted-foreground">{sample.context}</p>}
                <ul>{sample.checks.map((check, j) => <li key={j}>{checkLabels[check.kind]}「{check.value}」</li>)}</ul></div>)}</details>
            {run && <StartRun key={suite.id + ':' + suite.revision} suite={suite} workspaceId={workspaceId} actorId={actorId} baseline={baseline} />}{edit && run && <SkillTrialForm workspaceId={workspaceId} actorId={actorId} suite={suite} />}</section>
          {report && <RunReport key={report.id} initial={report} workspaceId={workspaceId} />}
          <section className={panel}><h2 className="font-semibold">运行历史</h2>
            {history && history.items.map(item => <Link key={item.id} className="block rounded-lg border p-3 text-sm hover:bg-accent"
              href={href({suite_id: suite.id, run_id: item.id, history_offset: String(historyOffset)})}><strong>{item.labels}</strong>
              <span className="mt-1 block text-muted-foreground">{item.createdAt.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} · 修订 {item.revision} · 已处理 {item.finished}/{item.total}{item.errors ? ' · 执行失败 ' + item.errors : ''}</span></Link>)}
            {!history?.items.length && <p className="text-sm text-muted-foreground">暂无运行记录。</p>}
            <div className="flex gap-3">{historyOffset > 0 && <Link className={link} href={href({suite_id: suite.id, history_offset: String(Math.max(0, historyOffset - pageSize))})}>较新运行</Link>}
              {history?.nextOffset != null && <Link className={link} href={href({suite_id: suite.id, history_offset: String(history.nextOffset)})}>较早运行</Link>}</div>
          </section>
        </>}
      </div>
    </div>
  </div>;
}

export default async function Page({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  let id: string;
  try {
    const scope = await requireWorkbenchAccess(await headers(), query.workspace_id, 'read');
    id = scope.workspaceId;
    if (query.workspace_id) return await workspace(query, id, scope.actorId);
  } catch (error) {
    const response = workbenchError(error instanceof AgentStudioError ? new WorkbenchProblem(error.status, error.message) : error);
    return <p role="alert" className={panel}>{(await response.json()).message}</p>;
  }
  redirect('/workbench/evaluations?' + new URLSearchParams({ ...query, workspace_id: id }));
}
