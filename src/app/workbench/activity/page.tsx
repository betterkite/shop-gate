import { headers } from 'next/headers';
import Link from 'next/link';
import { prisma } from '@/lib/db/client';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { workbenchHref } from '@/lib/workbench/navigation';

const states: Record<string, string> = {
  running: '进行中',
  accounting: '核对用量中',
  complete: '已完成',
  failed: '未完成',
};
const lanes: Record<string, string> = {
  hooks: '工作流触发规则', retention: '历史对话保留', knowledge: '外部知识库', images: '图片费用核对', inbound: '消息通道',
  flows: '协作流程',
  automation: '计划与交付',
  chat: '助手对话',
  evaluations: '助手评测',
};
type Operation = {
  id: string;
  agent: string;
  version: number;
  state: string;
  started_at: Date;
  tokens: bigint;
};
const number = new Intl.NumberFormat('zh-CN');
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short',
  timeStyle: 'medium',
  timeZone: 'Asia/Shanghai',
});

export default async function ActivityPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; workspace_id?: string }>;
}) {
  const query = await searchParams;
  const requestedPage = Number(query.page || 1);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? Math.min(100000, requestedPage) : 1;
  let scope;
  try {
    scope = await requireWorkbenchAccess(await headers(), query.workspace_id, 'read');
  } catch (error) {
    if (error instanceof WorkbenchProblem) return <p role="alert">{error.message}</p>;
    throw error;
  }
  const { workspaceId, actorId } = scope;
  const [totals, rows, health] = await prisma.$transaction(
    [
      prisma.$queryRaw<{ runs: bigint; tokens: bigint; complete: bigint }[]>`
      SELECT COUNT(*) AS runs, COALESCE(SUM(tokens), 0)::bigint AS tokens, COUNT(*) FILTER (WHERE state='complete') AS complete
      FROM workbench_agent_operations WHERE workspace_id=${workspaceId} AND actor_id=${actorId}`,
      prisma.$queryRaw<Operation[]>`
      SELECT o.id, COALESCE(r.definition->>'name', o.agent_id) AS agent, o.version, o.state, o.started_at, o.tokens
      FROM workbench_agent_operations o JOIN workbench_agent_releases r
        ON (o.workspace_id, o.agent_id, o.version) = (r.workspace_id, r.agent_id, r.version)
      WHERE o.workspace_id=${workspaceId} AND o.actor_id=${actorId}
      ORDER BY o.started_at DESC, o.id DESC LIMIT 20 OFFSET ${(page - 1) * 20}`,
      prisma.$queryRaw<
        { lane: string; checked_at: Date }[]
      >`SELECT lane, checked_at FROM workbench_worker_health`,
    ],
    { isolationLevel: 'RepeatableRead' },
  );
  const total = totals[0];
  const href = (n: number) => workbenchHref('/workbench/activity', workspaceId) + '&page=' + n;
  const pageCount = Math.max(1, Math.ceil(Number(total.runs) / 20));
  return (
    <main className="space-y-7">
      <div>
        <h1 className="text-3xl font-semibold tracking-tight">运行与用量</h1>
        <p className="mt-2 text-muted-foreground">
          查看你在当前空间发起的助手运行。用量按模型报告的输入和输出词元合计。
        </p>
      </div>
      <dl className="grid gap-3 sm:grid-cols-3">
        {(
          [
            ['运行次数', total.runs],
            ['已完成', total.complete],
            ['模型用量（词元）', total.tokens],
          ] as const
        ).map(([label, value]) => (
          <div key={label} className="rounded-xl border bg-card p-5">
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className="mt-2 text-2xl font-semibold">{number.format(value)}</dd>
          </div>
        ))}
      </dl>
      <section>
        <h2 className="mb-3 text-lg font-semibold">我的运行记录</h2>
        {rows.length ? (
          <div className="overflow-x-auto rounded-xl border">
            <table className="w-full whitespace-nowrap text-left text-sm">
              <thead className="bg-muted">
                <tr>
                  {['助手', '版本', '状态', '开始时间（北京时间）', '词元'].map((x) => (
                    <th key={x} className="px-4 py-3">
                      {x}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-t">
                    <td className="px-4 py-3">{r.agent}</td>
                    <td className="px-4">v{r.version}</td>
                    <td className="px-4">{states[r.state] ?? '处理中'}</td>
                    <td className="px-4">{timestamp.format(r.started_at)}</td>
                    <td className="px-4">{number.format(r.tokens)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="rounded-xl border bg-card p-5 text-muted-foreground">
            {page === 1 ? '还没有运行记录。与已发布的助手对话后，可以在这里核对结果。' : '本页没有运行记录。'}
          </p>
        )}
        {(pageCount > 1 || page > 1) && (
          <nav aria-label="运行记录分页" className="mt-3 flex gap-4 text-sm">
            {page > 1 && (
              <Link scroll={false} href={href(Math.min(page - 1, pageCount))}>
                上一页
              </Link>
            )}
            <span>
              第 {page} 页，共 {pageCount} 页
            </span>
            {page < pageCount && (
              <Link scroll={false} href={href(page + 1)}>
                下一页
              </Link>
            )}
          </nav>
        )}
      </section>
      <section>
        <h2 className="text-lg font-semibold">后台任务检查时间</h2>
        <p className="mb-3 mt-1 text-sm text-muted-foreground">
          显示各项服务上一次完成队列检查的时间（北京时间）。
        </p>
        <dl className="grid gap-2 sm:grid-cols-2">
          {Object.entries(lanes).map(([key, label]) => {
            const row = health.find((x) => x.lane === key);
            return (
              <div key={key} className="flex justify-between gap-2 rounded-lg border px-3 py-2 text-sm">
                <dt>{label}</dt>
                <dd>{row ? timestamp.format(row.checked_at) : '尚无检查记录'}</dd>
              </div>
            );
          })}
        </dl>
      </section>
    </main>
  );
}
