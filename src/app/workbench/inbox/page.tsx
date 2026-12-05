import { DeviceNotifications } from '@/components/workbench/mobile/DeviceNotifications';
import Link from 'next/link';
import { headers } from 'next/headers';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { actions, inboxLink, readInbox } from '@/lib/workbench/inbox';
import { workbenchHref } from '@/lib/workbench/navigation';

export const metadata = { title: '待我处理 · Shop Gate' };
export default async function Inbox({
  searchParams,
}: {
  searchParams: Promise<{ workspace_id?: string; page?: string }>;
}) {
  const params = await searchParams;
  const value = Number(params.page);
  const page = Number.isSafeInteger(value) && value > 0 ? Math.min(value, 100000) : 1;
  try {
    const scope = await requireWorkbenchAccess(await headers(), params.workspace_id);
    const { rows, more } = await readInbox(scope, page);
    const url = (n: number) => workbenchHref('/workbench/inbox', scope.workspaceId) + '&page=' + n;
    return (
      <main className="mx-auto max-w-4xl space-y-5">
        <h1 className="text-3xl font-semibold">待我处理</h1>
        <DeviceNotifications />
        <p className="text-muted-foreground">在当前空间查看分配给你的审核、交接文件和需要跟进的运行。</p>
        {rows.length ? (
          <ul className="divide-y rounded-xl border bg-card">
            {rows.map((item) => (
              <li key={[item.kind, item.id, item.detail].join('/')}>
                <Link
                  href={inboxLink(scope.workspaceId, item)}
                  className="block space-y-1 p-4 hover:bg-muted"
                >
                  <span className="text-sm text-primary">{actions[item.kind]}</span>
                  <strong className="block break-words">{item.title}</strong>
                  <time className="text-xs text-muted-foreground" dateTime={item.updated.toISOString()}>
                    {item.updated.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（北京时间）
                  </time>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="rounded-xl border p-5">
            {page === 1 ? '当前没有需要你处理的事项。' : '本页的事项已处理。'}
          </p>
        )}
        {(page > 1 || more) && (
          <nav aria-label="待办分页" className="flex gap-4 text-sm text-primary">
            {page > 1 && (
              <Link scroll={false} href={url(page - 1)}>
                上一页
              </Link>
            )}
            <span>第 {page} 页</span>
            {more && (
              <Link scroll={false} href={url(page + 1)}>
                下一页
              </Link>
            )}
          </nav>
        )}
      </main>
    );
  } catch (error) {
    if (error instanceof WorkbenchProblem) return <p role="alert">{error.message}</p>;
    throw error;
  }
}
