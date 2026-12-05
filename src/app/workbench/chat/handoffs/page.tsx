import { headers } from 'next/headers';
import Link from 'next/link';
import { z } from 'zod';
import { requireWorkbenchAccess, workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { chatHandoffHref, pinHref } from '@/lib/workbench/chat/handoffs/contracts';
import { handoffChoices, handoffDetail, listHandoffs } from '@/lib/workbench/chat/handoffs/store';
import { HandoffAction, SendForm } from './forms';

export const dynamic = 'force-dynamic';
export const metadata = { title: '对话交接 · Shop Gate' };
const labels = { pending: '待确认', accepted: '已接续', revoked: '已撤回', expired: '已过期' };
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  try {
    const q = z
      .object({
        workspace_id: z.string().min(1),
        id: z.uuid().optional(),
        chat_id: z.uuid().optional(),
        page: z.coerce.number().int().min(1).max(50000).default(1),
        materials: z.coerce.number().int().min(1).max(50000).default(1),
      })
      .parse(await searchParams);
    const h = await headers(),
      s = await requireWorkbenchAccess(h, q.workspace_id, 'read');
    const ws = s.workspaceId,
      base = '/workbench/chat/handoffs?' + new URLSearchParams({ workspace_id: ws });
    async function compose(chatId: string) {
      try {
        await requireWorkbenchAccess(h, ws, 'deliver');
      } catch (error) {
        if (error instanceof WorkbenchProblem && error.status === 403) return null;
        throw error;
      }
      return handoffChoices(h, s, chatId, (q.materials - 1) * 20);
    }
    const [list, item, choices] = await Promise.all([
      listHandoffs(s, (q.page - 1) * 20),
      q.id ? handoffDetail(h, s, q.id) : null,
      q.chat_id ? compose(q.chat_id) : null,
    ]);
    return (
      <main className="mx-auto max-w-4xl space-y-5">
        <h1 className="text-2xl font-semibold">对话交接</h1>
        {q.chat_id && !choices && (
          <p className="text-sm text-muted-foreground">
            发送交接需要工作区交付权限。你可以在下方查看自己的交接记录。
          </p>
        )}
        {q.chat_id && choices && (
          <SendForm
            key={q.chat_id}
            workspaceId={ws}
            chatId={q.chat_id}
            choices={choices}
            materialsPage={q.materials}
          />
        )}
        {item && (
          <section className="space-y-3 rounded-xl border bg-card p-4">
            <h2 className="font-semibold">
              {item.sender} → {item.recipient} · {labels[item.status]}
            </h2>
            <p className="text-sm text-muted-foreground">
              有效至 {new Date(item.expiresAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}
              （北京时间）
            </p>
            {item.brief && (
              <>
                <dl className="space-y-2 text-sm">
                  {[
                    ['目标', item.brief.goal],
                    ['下一步', item.brief.nextStep],
                    ['验收条件', item.brief.acceptance],
                  ].map(([k, v]) => (
                    <div key={k}>
                      <dt className="font-medium">{k}</dt>
                      <dd className="whitespace-pre-wrap break-words">{v}</dd>
                    </div>
                  ))}
                </dl>
                <h3 className="font-medium">近两轮证据摘录</h3>
                {item.brief.evidence.length === 0 && <p className="text-sm">尚无已完成问答。</p>}
                {item.brief.evidence.map((e) => (
                  <blockquote key={e.seq} className="border-l-2 pl-3 text-sm">
                    <strong>第 {e.seq} 轮</strong>
                    <p>{e.question}</p>
                    <p>{e.answer}</p>
                  </blockquote>
                ))}
                {item.brief.pins.map((p) => (
                  <Link
                    className="block break-all text-sm text-primary underline"
                    key={p.kind + p.id + p.version}
                    href={pinHref(ws, p)}
                  >
                    {p.title} · v{p.version}
                  </Link>
                ))}
              </>
            )}
            {item.status === 'pending' && (
              <HandoffAction
                workspaceId={ws}
                id={item.id}
                action={item.direction === 'sent' ? 'revoke' : 'accept'}
              />
            )}
            {item.destinationChatId && (
              <Link
                className="text-primary underline"
                href={
                  '/workbench/chat?' +
                  new URLSearchParams({ workspace_id: ws, chat_id: item.destinationChatId })
                }
              >
                打开我的接续对话
              </Link>
            )}
          </section>
        )}
        <section className="space-y-3 rounded-xl border p-4">
          <h2 className="font-semibold">我的交接记录</h2>
          {!list.rows.length && <p className="text-sm">本页暂无交接记录。</p>}
          {list.rows.map((r) => (
            <Link className="block border-t py-2 text-sm" key={r.id} href={chatHandoffHref(ws, r.id)}>
              {r.sender} → {r.recipient} · {labels[r.status]} · {r.id.slice(0, 8)}
            </Link>
          ))}
          <nav className="flex gap-4 text-sm text-primary">
            {q.page > 1 && <Link href={base + '&page=' + (q.page - 1)}>上一页</Link>}
            {list.more && <Link href={base + '&page=' + (q.page + 1)}>下一页</Link>}
          </nav>
        </section>
      </main>
    );
  } catch (e) {
    return <p role="alert">{(await workbenchError(e).json()).message}</p>;
  }
}
