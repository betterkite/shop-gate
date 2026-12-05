import Link from 'next/link';
import { headers } from 'next/headers';
import { requireWorkbenchAccess, workbenchError } from '@/lib/workbench/access';
import { hookDashboard } from '@/lib/workbench/hooks/dashboard';
import { eventLabels, stateLabels } from '@/lib/workbench/hooks/contracts';
import { Handle, Register, Toggle } from './controls';

export const metadata = { title: '工作流触发规则 · Shop Gate' };
export const dynamic = 'force-dynamic';
const card = 'platform-card space-y-3 p-5';
type Params = { workspace_id?: string; view?: string; before?: string };

export default async function HooksPage({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  const view = params.view === 'todos' ? 'todos' : 'history';
  let actor, data;
  try {
    actor = await requireWorkbenchAccess(await headers(), params.workspace_id, 'read');
    data = await hookDashboard(actor, params.before, view);
  } catch (error) {
    return (
      <p className={card} role="alert">
        {(await workbenchError(error).json()).message}
      </p>
    );
  }
  const { workspaceId, actorId } = actor;
  const href = (section: string, args: Record<string, string> = {}) =>
    '/workbench/' + section + '?' + new URLSearchParams({ workspace_id: workspaceId, ...args });
  return (
    <main className="mx-auto max-w-5xl space-y-5 p-5">
      <header className="space-y-2">
        <h1 className="text-2xl font-semibold">工作流触发规则</h1>
        <p>在你执行的工作流到达指定状态时分派待办或发送通知。</p>
        <Link className="text-primary" href={href('automation')}>
          按时间运行工作流 · 自动化计划
        </Link>
      </header>
      {data.canManage && (
        <section className={card}>
          <h2 className="font-semibold">注册规则</h2>
          <Register
            {...{
              workspaceId,
              releases: data.releases,
              members: data.members,
              connections: data.connections,
            }}
          />
        </section>
      )}
      <section className={card}>
        <h2 className="font-semibold">我的规则</h2>
        {!data.rules.length && <p>尚未注册规则。</p>}
        <ul className="divide-y">
          {data.rules.map((h) => (
            <li key={h.id} className="flex flex-wrap justify-between gap-3 py-3">
              <div>
                <strong>
                  {h.name} · v{h.version}
                </strong>
                <p>
                  {eventLabels[h.event_kind]} · {h.assignee_id ? '分派给' : '通知'} {h.destination}
                </p>
                <p className="text-sm text-muted-foreground">
                  {h.enabled ? '已启用' : '已暂停'} · 执行成员 {h.actor_id}
                </p>
              </div>
              {(h.enabled ? data.canPause : data.canManage && (!h.connection_id || data.canNotify)) && (
                <Toggle workspaceId={workspaceId} id={h.id} enabled={h.enabled} notify={!!h.connection_id} />
              )}
            </li>
          ))}
        </ul>
      </section>
      <section className={card}>
        <nav className="flex gap-4">
          <Link aria-current={view === 'history' ? 'page' : undefined} href={href('hooks')}>
            触发历史
          </Link>
          <Link aria-current={view === 'todos' ? 'page' : undefined} href={href('hooks', { view: 'todos' })}>
            我的待办
          </Link>
        </nav>
        {!data.rows.length && <p>{view === 'todos' ? '没有待处理事项。' : '暂无触发记录。'}</p>}
        <ol className="divide-y">
          {data.rows.map((row) => (
            <li id={'hook-delivery-' + row.id} key={row.id} className="space-y-1 py-3">
              <strong>
                {row.name} · v{row.version} · {eventLabels[row.event_kind]}
              </strong>
              {row.source_detail && <p>{row.source_detail}</p>}
              <p>
                {stateLabels[row.state]} · {row.destination}
                {row.reason && ' · ' + row.reason}
              </p>
              <p className="text-sm">
                事件 #{row.source_event} · {row.occurred_at.toISOString()} ·{' '}
                <Link
                  className="text-primary"
                  href={
                    href('flows', { run_id: row.run_id }) +
                    (row.node_id ? '#flow-node-' + encodeURIComponent(row.node_id) : '')
                  }
                >
                  查看运行{row.node_id && ' · ' + row.node_id}
                </Link>
              </p>
              {row.receipt && <p className="text-sm">连接回执 {row.receipt}</p>}
              {row.assignee_id === actorId && row.state === 'todo' && (
                <Handle workspaceId={workspaceId} id={row.id} />
              )}
            </li>
          ))}
        </ol>
        {data.next && (
          <Link className="text-primary" href={href('hooks', { view, before: data.next })}>
            更早的记录
          </Link>
        )}
      </section>
    </main>
  );
}
