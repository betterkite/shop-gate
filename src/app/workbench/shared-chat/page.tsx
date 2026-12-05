import Link from 'next/link';
import { headers } from 'next/headers';
import { z } from 'zod';
import { requireWorkbenchAccess, workbenchError } from '@/lib/workbench/access';
import { readShared } from '@/lib/workbench/chat/controls';

export const dynamic = 'force-dynamic';
export default async function SharedChat({
  searchParams,
}: {
  searchParams: Promise<{ workspace_id?: string; id?: string; before?: string }>;
}) {
  try {
    const p = await searchParams;
    const scope = await requireWorkbenchAccess(
      await headers(),
      z.string().min(1).parse(p.workspace_id),
      'read',
    );
    const id = z.uuid().parse(p.id);
    const before = p.before ? z.coerce.number().int().positive().max(2147483647).parse(p.before) : undefined;
    const data = await readShared(scope, id, before);
    return (
      <main className="mx-auto max-w-3xl space-y-5">
        <header>
          <p className="text-sm text-muted-foreground">空间共享 · 只读</p>
          <h1 className="mt-1 text-2xl font-semibold">{data.title}</h1>
        </header>
        {data.turns.map((t) => (
          <article key={t.seq} className="space-y-3 rounded-xl border bg-card p-5">
            <h2 className="text-sm font-medium">第 {t.seq} 轮</h2>
            <p className="whitespace-pre-wrap">{t.question}</p>
            <p className="text-sm font-semibold">{data.agent}</p>
            <p className="whitespace-pre-wrap">{t.answer}</p>
          </article>
        ))}
        {!data.turns.length && <p>还没有可阅读的已完成问答。</p>}
        {data.more && (
          <Link
            className="text-primary"
            href={
              '/workbench/shared-chat?' +
              new URLSearchParams({ workspace_id: scope.workspaceId, id, before: String(data.turns[0].seq) })
            }
          >
            较早的问答
          </Link>
        )}
        {before && (
          <Link
            className="ml-3 text-primary"
            href={'/workbench/shared-chat?' + new URLSearchParams({ workspace_id: scope.workspaceId, id })}
          >
            回到最新
          </Link>
        )}
      </main>
    );
  } catch (e) {
    return <p role="alert">{(await workbenchError(e).json()).message}</p>;
  }
}
