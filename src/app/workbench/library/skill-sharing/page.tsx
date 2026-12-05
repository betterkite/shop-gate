import Link from 'next/link';
import { headers } from 'next/headers';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { libraryError } from '@/lib/workbench/library/http';
import { referencePath } from '@/lib/workbench/library/types';
import { pageOffset } from '@/lib/workbench/library/validation';
import { listSkillShares } from '@/lib/workbench/library/skill-sharing/store';
import { ShareDecision } from './actions';

export const dynamic = 'force-dynamic';

export default async function SkillSharingPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  try {
    const raw = await searchParams;
    if (Object.values(raw).some(Array.isArray) || typeof raw.workspace_id !== 'string')
      throw new WorkbenchProblem(400, '请选择一个工作区。');
    const { workspaceId } = await requireWorkbenchAccess(await headers(), raw.workspace_id, 'edit');
    const direction = raw.direction === 'outgoing' ? 'outgoing' : 'incoming';
    const offset = pageOffset(typeof raw.offset === 'string' ? raw.offset : null);
    const { items, nextOffset } = await listSkillShares(workspaceId, direction, offset);
    const page = (side: string, start = 0) =>
      '/workbench/library/skill-sharing?' +
      new URLSearchParams({ workspace_id: workspaceId, direction: side, offset: String(start) });
    return (
      <section className="mx-auto w-full max-w-4xl space-y-4">
        <Link
          className="text-sm text-primary underline"
          href={'/workbench/library?' + new URLSearchParams({ workspace_id: workspaceId, drafts: '1' })}
        >
          返回资料库
        </Link>
        <h1 className="text-2xl font-semibold">技能分享</h1>
        <nav className="flex gap-4 text-sm">
          {(['incoming', 'outgoing'] as const).map((side) => (
            <Link
              key={side}
              aria-current={side === direction ? 'page' : undefined}
              className="text-primary underline"
              href={page(side)}
            >
              {side === 'incoming' ? '收到的分享' : '发出的分享'}
            </Link>
          ))}
        </nav>
        <Link
          className="text-sm text-primary underline"
          href={'/workbench/library?' + new URLSearchParams({ workspace_id: workspaceId, kind: 'skill' })}
        >
          选择要分享的技能版本
        </Link>
        <ul className="divide-y rounded-xl border bg-card">
          {!items.length && <li className="p-4 text-sm text-muted-foreground">当前没有分享记录。</li>}
          {items.map((item) => (
            <li className="space-y-2 p-4" key={item.id}>
              <h2 className="font-medium">
                {item.title} · v{item.versionLabel}
              </h2>
              <p className="break-all text-sm">
                来源 {item.origin} · 目标 {item.target} · 分享人 {item.sharedBy}
              </p>
              <p className="break-all font-mono text-xs text-muted-foreground">SHA-256 {item.digest}</p>
              {item.importedItem && (
                <Link
                  className="text-sm text-primary underline"
                  href={referencePath(workspaceId, item.importedItem, 1) + '&drafts=1'}
                >
                  查看导入快照
                </Link>
              )}
              {item.revoked ? (
                <p className="text-sm text-muted-foreground">分享已撤回</p>
              ) : (
                !item.importedItem && (
                  <ShareDecision
                    workspaceId={workspaceId}
                    grant={item.id}
                    digest={item.digest}
                    action={direction === 'incoming' ? 'import' : 'revoke'}
                  />
                )
              )}
            </li>
          ))}
        </ul>
        <nav className="flex gap-4 text-sm text-primary">
          {offset > 0 && <Link href={page(direction, Math.max(0, offset - 20))}>上一页</Link>}
          {nextOffset !== null && <Link href={page(direction, nextOffset)}>下一页</Link>}
        </nav>
      </section>
    );
  } catch (error) {
    return (
      <p role="alert" className="rounded-xl border p-4">
        {(await libraryError(error).json()).error}
      </p>
    );
  }
}
