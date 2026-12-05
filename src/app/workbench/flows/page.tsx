import type { Metadata } from 'next';
import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { requireWorkbenchAccess, recheckWorkbenchActor, workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { getFlow, getRun, listFlows, listPendingReviews, listRuns } from '@/lib/workbench/flows/store';
import { FlowError } from '@/lib/workbench/flows/design';
import { FlowEditor } from './editor';
import { getNodeSession } from '@/lib/workbench/flows/node-session';
import { NodeSession } from './node-session';
import { RunPanel } from './run-panel';
import { btn, caption, card, displayTime, href, primary, states } from './view';

export const metadata: Metadata = { title: '工作流 · Shop Gate' };
export const dynamic = 'force-dynamic';
type Params = { workspace_id?: string; view?: string; flow_id?: string; run_id?: string; node_id?: string; page?: string; filter?: string; after?: string; before?: string };

async function allowed(workspaceId: string, actorId: string, mode: 'edit' | 'run') {
  try { await recheckWorkbenchActor(workspaceId, actorId, mode); return true; }
  catch (err) {
    if (err instanceof WorkbenchProblem && [403,404].includes(err.status)) return false;
    throw err;
  }
}
export default async function FlowsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  const auth = await requireWorkbenchAccess(await headers(), params.workspace_id, 'read').catch(async err => ({
    message: (await workbenchError(err).json()).message as string,
  }));
  if ('message' in auth) return <p role="alert" className={card}>{auth.message}</p>;
  const { workspaceId, actorId } = auth;
  if (!params.workspace_id) redirect(href(workspaceId, Object.fromEntries(Object.entries(params).filter(([,v]) => typeof v === 'string'))));
  const [canEdit, canRun] = await Promise.all([allowed(workspaceId, actorId, 'edit'), allowed(workspaceId, actorId, 'run')]);
  const runsView = Boolean(params.run_id || params.view === 'runs');
  const mine = runsView && params.filter === 'my-reviews';
  const reviewLink = (options: Record<string,string> = {}) => href(workspaceId, { view: 'runs', filter: 'my-reviews', ...options });
  const position: Record<string,string> = {};
  if (mine && params.after) position.after = params.after;
  if (mine && params.before) position.before = params.before;
  const page = Math.max(1, Math.min(1000000, Number.parseInt(params.page || '1', 10) || 1));
  const listLink = (n: number) => href(workspaceId, { view: runsView ? 'runs' : 'flows', page: String(n) });
  let content;
  try {
    if (params.node_id !== undefined) {
      if (typeof params.node_id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(params.node_id) || typeof params.run_id !== 'string') {
        throw new FlowError('节点子会话链接无效');
      }
      content = <NodeSession workspaceId={workspaceId} session={await getNodeSession(auth, params.run_id, params.node_id)} />;
    } else if (params.run_id) {
      const run = await getRun(workspaceId, params.run_id);
      content = <RunPanel key={workspaceId + run.id} {...{ workspaceId, actorId, canRun, run }} />;
    } else if (params.flow_id || params.view === 'new') {
      const flow = params.flow_id ? await getFlow(workspaceId, params.flow_id) : null;
      content = <FlowEditor key={workspaceId + (flow?.id ?? 'new') + ':' + (flow?.revision ?? 0)} {...{ workspaceId, actorId, canEdit, canRun, flow }} />;
    } else if (mine) {
      if (!canRun) throw new FlowError('当前成员没有此工作空间的审批权限', 403);
      const { reviews, previous, next } = await listPendingReviews(auth, params.after, params.before);
      content = <section className={card} aria-labelledby="pending-reviews"><h2 id="pending-reviews" className="font-semibold">待我审核</h2>
        {!reviews.length && <p className={caption}>{params.after || params.before ? '本页的待办已处理。' : '当前空间没有需要你审核的节点。'}</p>}
        <ul className="divide-y">{reviews.map(row => <li key={row.id + '/' + row.nodeId}>
          <Link className="flex items-center justify-between gap-3 rounded-md py-3 hover:bg-accent"
            href={reviewLink({ ...position, run_id: row.id }) + '#flow-node-' + encodeURIComponent(row.nodeId)}>
            <span className="min-w-0"><strong className="block break-words">{row.nodeName}</strong>
              <span className={caption}>{row.name} · v{row.version} · 发起人 {row.actorId} · {displayTime(row.createdAt.toISOString())}</span></span>
            <span className="shrink-0 text-sm text-primary">{row.assigned ? '指派给我' : '开放审核'} ›</span>
          </Link></li>)}</ul>
        {(previous || next) && <nav className="flex gap-2" aria-label="审核待办分页">
          {previous && <Link className={btn} href={reviewLink({ before: previous })}>上一页</Link>}
          {next && <Link className={btn} href={reviewLink({ after: next })}>下一页</Link>}
        </nav>}
        {!reviews.length && (params.after || params.before) && <Link className={btn} href={reviewLink()}>返回待办首页</Link>}
      </section>;
    } else {
      const rows = runsView ? await listRuns(workspaceId, (page - 1) * 30) : await listFlows(workspaceId, (page - 1) * 30);
      content = <section className={card}>
        <div className="flex items-center justify-between gap-4"><h2 className="font-semibold">{runsView ? '任务执行记录' : '流程目录'}</h2>
          {!runsView && canEdit && <Link className={primary} href={href(workspaceId, { view: 'new' })}>新建流程</Link>}</div>
        {!rows.length && <p className={caption}>{runsView ? '本页暂无运行记录。发布流程后即可发起任务。' : '本页暂无流程。'}</p>}
        <ul className="divide-y">{rows.map(row => {
          const isRun = 'status' in row;
          return <li key={row.id}><Link className="flex items-center justify-between gap-3 rounded-md py-3 hover:bg-accent"
            href={href(workspaceId, isRun ? { run_id: row.id } : { flow_id: row.id })}>
            <span className="min-w-0"><strong className="block break-words">{row.name}</strong>
              <span className={caption}>{isRun ? displayTime(row.createdAt) + ' · v' + row.version : row.latestVersion ? '已发布 v' + row.latestVersion : '草稿'}</span></span>
            <span className="shrink-0 text-sm text-primary">{isRun ? states[row.status] : '查看流程'} ›</span>
          </Link>
            {isRun && row.agentNodes.length > 0 && <details className="mb-2 text-sm">
              <summary className="cursor-pointer">节点子会话（{row.agentNodes.length}）</summary>
              <ul className="flex flex-wrap gap-2 py-2">{row.agentNodes.map(node => <li key={node.id}>
                <Link className={btn} href={href(workspaceId, { run_id: row.id, node_id: node.id })}>{node.name}</Link>
              </li>)}</ul>
            </details>}
          </li>;
        })}</ul>
        {(page > 1 || rows.length === 30) && <nav className="flex gap-2" aria-label="分页">
          {page > 1 && <Link className={btn} href={listLink(page-1)}>上一页</Link>}
          {rows.length === 30 && <Link className={btn} href={listLink(page+1)}>下一页</Link>}</nav>}
      </section>;
    }
  } catch (err) {
    const message = err instanceof FlowError ? err.message : (await workbenchError(err).json()).message;
    content = <p role="alert" className={card}>{message}</p>;
  }
  return <main className="mx-auto w-full max-w-6xl space-y-5 px-4 py-6 sm:px-6">
    <header className="space-y-4"><h1 className="text-2xl font-semibold tracking-tight">协作流程</h1>
      <p className={caption}>{workspaceId.startsWith('account:') ? '个人工作空间' : '共享工作空间 · ' + workspaceId}</p>
      <nav className="flex gap-2" aria-label="工作流视图">
        <Link className={runsView ? btn : primary} href={href(workspaceId)}>流程设计</Link>
        <Link className={runsView ? primary : btn} href={href(workspaceId, { view: 'runs' })}>任务执行</Link>
      </nav></header>
    {runsView && canRun && <div role="group" aria-label="任务筛选" className="flex flex-wrap gap-2">
      <Link className={mine ? btn : primary} aria-current={!mine && !params.run_id ? 'page' : undefined}
        href={href(workspaceId,{ view: 'runs' })}>全部任务</Link>
      <Link className={mine ? primary : btn} aria-current={mine && !params.run_id ? 'page' : undefined}
        href={reviewLink(params.run_id ? position : {})}>待我审核</Link>
    </div>}
    {content}
  </main>;
}
