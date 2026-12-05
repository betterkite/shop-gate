import Link from 'next/link';
import { headers } from 'next/headers';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { fileRunners } from '@/lib/workbench/environments/choices';
import { workbenchHref } from '@/lib/workbench/navigation';
import { Volume } from './volume';
export const metadata = { title: '项目运行环境 · Shop Gate' };
export default async function Environments({
  searchParams,
}: {
  searchParams: Promise<{ workspace_id?: string }>;
}) {
  try {
    const s = await requireWorkbenchAccess(await headers(), (await searchParams).workspace_id, 'read'),
      runners = await fileRunners(s.workspaceId);
    return (
      <main className="mx-auto max-w-4xl space-y-5">
        <h1 className="text-3xl font-semibold">项目运行环境</h1>
        <p className="text-muted-foreground">
          从已授权的项目目录读取经营资料，预览文本、核对列统计，或选择已注册的业务报表模板运行分组汇总。
        </p>
        {runners.length ? (
          <Volume ws={s.workspaceId} runners={runners} />
        ) : (
          <p className="rounded-xl border bg-card p-5">
            当前空间还没有启用文件目录。请由管理员配置空间专用的运行环境，再到连接器中绑定。
          </p>
        )}
        <Link className="text-sm text-primary" href={workbenchHref('/workbench/connections', s.workspaceId)}>
          查看连接器
        </Link>
      </main>
    );
  } catch (e) {
    if (e instanceof WorkbenchProblem) return <p role="alert">{e.message}</p>;
    throw e;
  }
}
