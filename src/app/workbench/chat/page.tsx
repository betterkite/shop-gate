import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { MessageSquare, Plus } from 'lucide-react';
import {
  requireWorkbenchAccess,
  recheckWorkbenchActor,
  workbenchError,
  WorkbenchProblem,
} from '@/lib/workbench/access';
import { listAgentReleases } from '@/lib/workbench/agents/registry';
import { getChat, listChats, pageSize } from '@/lib/workbench/chat/store';
import { ChatRoom } from './room';
import { button, chatHref, muted, panel, primary } from './view';

export const dynamic = 'force-dynamic';
export const metadata = { title: '智能体对话 · Shop Gate' };
type Params = { workspace_id?: string; chat_id?: string; offset?: string; before?: string };

export default async function ChatDesk({ searchParams }: { searchParams: Promise<Params> }) {
  const query = await searchParams;
  const auth = await requireWorkbenchAccess(await headers(), query.workspace_id, 'read').catch(
    async (err) => ({
      message: (await workbenchError(err).json()).message as string,
    }),
  );
  if ('message' in auth)
    return (
      <p className={panel} role="alert">
        {auth.message}
      </p>
    );
  const { workspaceId, actorId } = auth;
  if (!query.workspace_id) redirect(chatHref(workspaceId, { ...query }));
  try {
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(2147483647)
      .parse(query.offset ?? 0);
    const before = query.before
      ? z.coerce.number().int().positive().max(2147483647).parse(query.before)
      : undefined;
    const [history, page, releases, canRun] = await Promise.all([
      listChats(auth, offset),
      query.chat_id ? getChat(auth, z.uuid().parse(query.chat_id), before) : null,
      query.chat_id ? [] : listAgentReleases(workspaceId, undefined, 0, pageSize + 1),
      recheckWorkbenchActor(workspaceId, actorId, 'run')
        .then(() => true)
        .catch((e) => {
          if (e instanceof WorkbenchProblem && e.status === 403) return false;
          throw e;
        }),
    ]);
    const base: Record<string, string> = query.chat_id ? { chat_id: query.chat_id } : {};
    return (
      <main className="mx-auto max-w-7xl space-y-5">
        <header>
          <h1 className="text-2xl font-semibold tracking-tight">智能体对话</h1>
          <p className={'mt-1 ' + muted}>
            {workspaceId.startsWith('account:') ? '个人工作空间' : '共享工作空间'} · {page?.chat.sharedId ? '本段对话已开启空间只读共享' : '对话记录默认仅自己可见'}
          </p>
          {page && <Link className="text-sm underline" href={'/workbench/environments?' + new URLSearchParams({workspace_id:workspaceId,chat_id:page.chat.id})}>查看本对话的运行实例</Link>}
        </header>
        <div className="grid items-start gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
          <aside className={panel}>
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-semibold">我的对话</h2>
              {canRun && (
                <Link className={primary} href={chatHref(workspaceId)}>
                  <Plus size={15} />
                  新对话
                </Link>
              )}
            </div>
            <nav aria-label="对话历史" className="mt-4 space-y-1">
              {history.rows.map((chat) => (
                <Link
                  key={chat.id}
                  aria-current={page?.chat.id === chat.id ? 'page' : undefined}
                  href={chatHref(workspaceId, { chat_id: chat.id, offset: String(offset) })}
                  className={
                    'block rounded-lg px-3 py-2.5 ' +
                    (page?.chat.id === chat.id ? 'bg-accent text-accent-foreground' : 'hover:bg-muted')
                  }
                >
                  <span className="block truncate text-sm font-semibold">{chat.title}</span>
                  <span className="text-xs text-muted-foreground">
                    {chat.agentName} · v{chat.version} · {chat.turnCount} 轮
                  </span>
                </Link>
              ))}
            </nav>
            {!history.rows.length && (
              <div className="space-y-2 py-5 text-muted-foreground">
                <MessageSquare size={20} aria-hidden />
                <p className="text-sm">{offset ? '本页没有更多对话。' : '还没有对话记录。'}</p>
              </div>
            )}
            {(offset > 0 || history.hasMore) && (
              <nav aria-label="对话目录分页" className="mt-3 flex gap-2">
                {offset > 0 && (
                  <Link
                    className={button}
                    href={chatHref(workspaceId, { ...base, offset: String(Math.max(0, offset - pageSize)) })}
                  >
                    上一页
                  </Link>
                )}
                {history.hasMore && (
                  <Link
                    className={button}
                    href={chatHref(workspaceId, { ...base, offset: String(offset + pageSize) })}
                  >
                    下一页
                  </Link>
                )}
              </nav>
            )}
          </aside>
          <ChatRoom
            key={workspaceId + '/' + actorId + '/' + (page?.chat.id ?? 'new')}
            {...{ workspaceId, actorId, page, canRun, before }}
            agents={releases.slice(0, pageSize)}
            moreAgents={releases.length > pageSize}
          />
        </div>
      </main>
    );
  } catch (err) {
    return (
      <section className={panel}>
        <p role="alert">{(await workbenchError(err).json()).message}</p>
        <Link className={button + ' mt-3'} href={chatHref(workspaceId)}>
          返回我的对话
        </Link>
      </section>
    );
  }
}
