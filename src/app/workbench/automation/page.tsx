import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { CalendarClock } from 'lucide-react';
import { requireWorkbenchAccess, recheckWorkbenchActor, workbenchError, WorkbenchProblem, type WorkbenchAccess } from '@/lib/workbench/access';
import { prisma } from '@/lib/db/client';
import { index } from '@/lib/workbench/automation/http';
import type { Schedule } from '@/lib/workbench/automation/schedule';
import { history } from '@/lib/workbench/automation/store';
import type { RunStatus } from '@/lib/workbench/automation/types';
import { Action, PlanForm, Refresh } from './controls';

export const metadata: Metadata = { title: '自动化计划 · Shop Gate' };
export const dynamic = 'force-dynamic';

type Params = { workspace_id?: string; plan_id?: string; view?: string; before?: string };
const statuses: Record<RunStatus, string> = {
  queued: '已排队', tracking: '跟踪工作流', ready: '待投递', sending: '正在投递', completed: '已完成',
  failed: '执行失败', interrupted: '等待重试', cancelled: '已取消', delivery_failed: '投递失败', delivery_unknown: '送达待核实', skipped: '已跳过',
};
const card = 'platform-card space-y-4 p-5';
const link = 'inline-flex min-h-8 items-center rounded-md border bg-card px-3 text-sm font-medium hover:bg-accent';
const muted = 'text-sm text-muted-foreground';
function scheduleText(s: Schedule) {
  if (s.kind === 'interval') return '每 ' + s.minutes + ' 分钟';
  const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
  return (s.days.length === 7 ? '每天' : [1, 2, 3, 4, 5, 6, 0].filter(d => s.days.includes(d)).map(d => '周' + weekdays[d]).join('、')) + ' ' + s.time;
}
function time(date: Date, timezone: string) {
  return date.toLocaleString('zh-CN', { timeZone: timezone, hourCycle: 'h23' });
}
async function allowed(actor: WorkbenchAccess, mode: 'edit' | 'run' | 'deliver') {
  try { await recheckWorkbenchActor(actor.workspaceId, actor.actorId, mode); return true; }
  catch (error) { if (error instanceof WorkbenchProblem && [403, 404].includes(error.status)) return false; throw error; }
}

export default async function AutomationPage({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  let actor: WorkbenchAccess;
  try { actor = await requireWorkbenchAccess(await headers(), params.workspace_id, 'read'); }
  catch (error) { return <p className={card} role="alert">{(await workbenchError(error).json()).message}</p>; }
  const { workspaceId } = actor;
  const href = (rest: Record<string, string> = {}, section = 'automation') =>
    '/workbench/' + section + '?' + new URLSearchParams({ workspace_id: workspaceId, ...rest });
  if (!params.workspace_id) redirect(href());
  const [data, canEdit, canRun, canDeliver] = await Promise.all([
    index(actor), allowed(actor, 'edit'), allowed(actor, 'run'), allowed(actor, 'deliver'),
  ]);
  const { plans, flows, connections } = data;
  const plan = plans.find(p => p.id === params.plan_id);
  const canOperate = Boolean(plan && plan.actor_id === actor.actorId && canRun && (!plan.connection_id || canDeliver));
  const canChange = canOperate && canEdit;
  const flowName = (flowId: string, version: number) => flows.find(f => f.flow_id === flowId && f.version === version)?.name ?? flowId;
  let content;
  if (params.plan_id && !plan) content = <p className={card} role="alert">当前工作空间未找到此计划。</p>;
  else if (params.view === 'new' || params.view === 'edit') {
    const editing = params.view === 'edit';
    content = canEdit && canRun && (!editing || (plan && canChange))
      ? <PlanForm key={workspaceId + (plan?.id ?? 'new')} {...{ workspaceId, flows, connections, canDeliver }}
          edit={editing && plan ? { id: plan.id, schedule: plan.schedule } : undefined} />
      : <p className={card} role="alert">当前成员无法配置此计划。</p>;
  } else if (plan) {
    const { runs, next } = await history(prisma, workspaceId, plan.id, params.before ?? null);
    const zone = plan.schedule.timezone;
    const action = { workspaceId, planId: plan.id };
    content = <>
      <section className={card}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><p className={muted}>{plan.next_at ? '计划已启用' : '计划已暂停'}</p>
            <h2 className="break-words text-xl font-semibold">{plan.name}</h2></div>
          <div className="flex flex-wrap items-start gap-2">
            {canOperate && <Action {...action} action="run">立即运行</Action>}
            {canEdit && (plan.next_at || canOperate)
              && <Action {...action} action={plan.next_at ? 'pause' : 'resume'}>{plan.next_at ? '暂停计划' : '恢复计划'}</Action>}
            {canChange && <Link className={link} href={href({ plan_id: plan.id, view: 'edit' })}>修改规则</Link>}
          </div>
        </div>
        <dl className="grid gap-4 border-t pt-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
          <div><dt className={muted}>固定发布版本</dt><dd><Link className="text-primary" href={href({ flow_id: plan.flow_id }, 'flows')}>
            {flowName(plan.flow_id, plan.version)} · v{plan.version}</Link></dd></div>
          <div><dt className={muted}>触发规则</dt><dd>{scheduleText(plan.schedule)} · {zone}</dd></div>
          <div><dt className={muted}>下次触发</dt><dd>{plan.next_at ? time(plan.next_at, zone) : '已暂停'}</dd></div>
          <div><dt className={muted}>投递目标</dt><dd>{plan.connection_id ? connections.find(c => c.id === plan.connection_id)?.name ?? '已绑定的连接当前不可用' : '仅保存运行结果'}</dd></div>
          <div><dt className={muted}>执行成员</dt><dd className="break-all">{plan.actor_id === actor.actorId ? '我' : plan.actor_id}</dd></div>
        </dl>
        {plan.input && <details><summary className="cursor-pointer text-sm">查看固定运行输入</summary>
          <pre className="mt-2 whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-sm">{plan.input}</pre></details>}
      </section>
      <section className={card}>
        <div className="flex items-center justify-between"><h2 className="text-lg font-semibold">运行时间线</h2>
          <Refresh active={!params.before && runs.some(r => ['queued', 'tracking', 'ready', 'sending'].includes(r.status))} /></div>
        {!runs.length && <p className={muted}>暂无运行记录。</p>}
        <ol className="space-y-3">{runs.map(run => {
          const retry = ['failed', 'interrupted', 'cancelled', 'delivery_failed', 'delivery_unknown'].includes(run.status);
          const receipt = run.receipt?.id;
          return <li key={run.id} className="space-y-2 rounded-lg border p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="font-semibold">{run.trigger === 'manual' ? '手动运行' : '定时运行'} · {time(run.scheduled_at, zone)}</span>
              <span className="rounded-md bg-muted px-2 py-1">{statuses[run.status]}</span></div>
            <ol className="space-y-1 border-l pl-4 text-sm">{run.events.map((item, i) => <li key={i}>
              <time className="mr-2 text-muted-foreground">{time(new Date(item.at), zone)}</time>{item.message}</li>)}</ol>
            {run.flow_run_id && <Link className="text-sm text-primary" href={href({ run_id: run.flow_run_id }, 'flows')}>查看工作流执行记录</Link>}
            {run.output && <details><summary className="cursor-pointer text-sm">查看输出</summary>
              <pre className="mt-2 whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-sm">{run.output}</pre></details>}
            {receipt && <p className="break-all text-sm">投递回执 <code>{receipt}</code></p>}
            {canOperate && retry && <Action {...action} action="retry" runId={run.id} revision={run.events.length}
              uncertain={run.status === 'delivery_unknown'}>{run.status.startsWith('delivery_') ? '重试投递' : '重试执行'}</Action>}
          </li>;
        })}</ol>
        <nav className="flex gap-2">{params.before && <Link className={link} href={href({ plan_id: plan.id })}>返回最新</Link>}
          {next && <Link className={link} href={href({ plan_id: plan.id, before: next })}>更早的记录</Link>}</nav>
      </section>
    </>;
  } else {
    content = <section className={card}>
      <div className="flex items-center justify-between"><h2 className="font-semibold">计划列表 <span className={muted}>({plans.length})</span></h2>
        {canEdit && canRun && <Link className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground" href={href({ view: 'new' })}>新建计划</Link>}</div>
      {!plans.length && <p className={muted}>当前工作空间还没有自动化计划。</p>}
      <ul className="divide-y">{plans.map(p => <li key={p.id}><Link className="flex flex-wrap items-center justify-between gap-4 py-4 hover:text-primary"
        href={href({ plan_id: p.id })}><div><h3 className="font-medium">{p.name}</h3>
          <p className={muted}>{flowName(p.flow_id, p.version)} · v{p.version} · {scheduleText(p.schedule)}</p></div>
          <span className={muted}>{p.next_at ? '下次 ' + time(p.next_at, p.schedule.timezone) + ' · ' + p.schedule.timezone : '已暂停'}</span>
        </Link></li>)}</ul>
    </section>;
  }
  return <main className="mx-auto w-full max-w-6xl space-y-5 px-4 py-6 sm:px-6">
    <header className="flex flex-wrap items-center justify-between gap-3"><h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
      <CalendarClock className="h-6 w-6 text-primary" aria-hidden />自动化计划</h1>
      {(params.plan_id || params.view) && <Link className={link} href={href()}>全部计划</Link>}</header>
    {content}
  </main>;
}
