import { headers } from 'next/headers';
import Link from 'next/link';
import { z } from 'zod';
import { requireWorkbenchAccess, workbenchError } from '@/lib/workbench/access';
import { businessDashboard } from '@/lib/workbench/connections/business-dashboard';
import { BusinessRules } from './rules';

export const dynamic = 'force-dynamic';
export default async function BusinessTools({
  searchParams,
}: {
  searchParams: Promise<{ workspace_id?: string; agent_id?: string; offset?: string }>;
}) {
  const p = await searchParams;
  try {
    const s = await requireWorkbenchAccess(await headers(), p.workspace_id, 'read');
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(2147483610)
      .parse(p.offset ?? 0);
    const agent = z
      .string()
      .regex(/^[A-Za-z0-9_.:-]{1,191}$/)
      .optional()
      .parse(p.agent_id);
    const data = await businessDashboard(s, agent, offset);
    const href = (pos: number, selected?: string) =>
      '/workbench/connections/rules?' +
      new URLSearchParams({
        workspace_id: s.workspaceId,
        offset: String(pos),
        ...(selected && { agent_id: selected }),
      });
    return (
      <main className="mx-auto max-w-4xl space-y-5">
        <h1 className="text-2xl font-semibold">助手经营工具权限</h1>
        <Link
          className="underline"
          href={'/workbench/connections?' + new URLSearchParams({ workspace_id: s.workspaceId })}
        >
          登记或检查工具连接
        </Link>
        <p>先在助手发布版本中选择只读连接，再为该助手设置空间调用规则。两项授权都生效后，助手才能读取。</p>
        <nav className="flex flex-wrap gap-3" aria-label="选择助手">
          {data.agents.map((a) => (
            <Link
              key={a.id}
              aria-current={a.id === data.selected ? 'page' : undefined}
              className="underline"
              href={href(offset, a.id)}
            >
              {a.name}
            </Link>
          ))}
          {offset > 0 && <Link href={href(Math.max(0, offset - 30))}>上一页助手</Link>}
          {data.more && <Link href={href(offset + 30)}>下一页助手</Link>}
        </nav>
        <BusinessRules
          key={[s.workspaceId, data.selected, JSON.stringify(data.rules)].join('/')}
          ws={s.workspaceId}
          data={{
            ...data,
            reviews: data.reviews.map((v) => ({ ...v, expires: v.expires.toISOString() })),
            history: data.history.map((v) => ({ ...v, created: v.created.toISOString() })),
          }}
        />
      </main>
    );
  } catch (e) {
    return <p role="alert">{(await workbenchError(e).json()).message}</p>;
  }
}
