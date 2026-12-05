import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { ArrowLeft, ArrowRight, FileCheck2, FolderOpen, History, MessageSquare } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { requireWorkbenchAccess, workbenchError } from '@/lib/workbench/access';
import { allowed, projectAccess, projectDirectory } from '@/lib/workbench/projects/access';
import { handoffDirectory, readHandoff } from '@/lib/workbench/projects/handoffs';
import { projectResults } from '@/lib/workbench/projects/results';
import { locationSchema, phaseLabel, studioHref } from '@/lib/workbench/projects/contracts';
import { referencePath } from '@/lib/workbench/library/types';
import { getArchiveMessagePage } from '@/lib/services/message';
import { HandoffControls, InspectResult, ProjectForm } from './actions';

export const metadata = { title: '项目工作室 · Shop Gate' };
export const dynamic = 'force-dynamic';
const panel = 'min-w-0 rounded-xl border bg-card p-5 shadow-sm';
const link = 'text-sm font-medium text-primary hover:underline';
const date = (d: Date | string | null) =>
  d ? new Date(d).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未记录';
const paging = (page: number, more: boolean, href: (p: number) => string) => (
  <nav className="flex items-center gap-4 text-sm" aria-label="分页">
    {page > 1 && (
      <Link className={link} href={href(page - 1)}>
        上一页
      </Link>
    )}
    <span>第 {page} 页</span>
    {more && (
      <Link className={link} href={href(page + 1)}>
        下一页
      </Link>
    )}
  </nav>
);

export default async function StudioPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const h = await headers(),
    parsed = locationSchema.safeParse(await searchParams);
  if (!parsed.success) return <p role="alert">项目工作室链接无效。</p>;
  const q = parsed.data;
  const ws = q.workspace_id;
  if (!ws) {
    const a = await requireWorkbenchAccess(h, undefined, 'read');
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(await searchParams)) if (typeof v === 'string') p.set(k, v);
    p.set('workspace_id', a.workspaceId);
    redirect('/workbench/projects?' + p);
  }
  try {
    if (!q.project_id) {
      const directory = await projectDirectory(h, ws, q.q, q.page);
      return (
        <main className="mx-auto max-w-6xl space-y-6">
          <header>
            <h1 className="text-3xl font-semibold tracking-tight">项目工作室</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              {ws.startsWith('account:') ? '个人空间 · 我创建的项目' : '共享空间 · 当前项目'}
            </p>
          </header>
          <form className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="workspace_id" value={ws} />
            <label className="grid gap-1 text-sm">
              查找项目
              <input
                name="q"
                defaultValue={q.q}
                maxLength={120}
                type="search"
                placeholder="输入项目名称"
                className="rounded-lg border bg-background px-3 py-2"
              />
            </label>
            <Button variant="outline">搜索</Button>
          </form>
          {directory.canCreate && (
            <details className={panel}>
              <summary className="cursor-pointer font-medium">新建项目</summary>
              <div className="mt-4">
                <ProjectForm workspace={ws} />
              </div>
            </details>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            {directory.rows.map((row) => (
              <Link
                key={row.id}
                href={studioHref(ws, row.id)}
                className={panel + ' group hover:border-primary/50'}
              >
                <FolderOpen className="mb-4 text-primary" size={22} />
                <h2 className="break-words text-lg font-semibold group-hover:text-primary">{row.name}</h2>
                <p className="mt-2 text-xs text-muted-foreground">
                  {phaseLabel(row.status)} · 最近活动 {date(row.lastActiveAt)}
                </p>
              </Link>
            ))}
          </div>
          {!directory.rows.length && (
            <p className={panel}>{q.q ? '没有名称匹配的项目。' : '当前范围没有可见项目。'}</p>
          )}
          {paging(q.page, q.page * 20 < directory.total, (p) =>
            studioHref(ws, undefined, { q: q.q, page: String(p) }),
          )}
        </main>
      );
    }
    const id = q.project_id,
      { project } = await projectAccess(h, ws, id);
    const chat = '/' + encodeURIComponent(id) + '/chat?' + new URLSearchParams({ workspace_id: ws });
    const archive = '/history?' + new URLSearchParams({ workspace_id: ws, project: id, tab: 'files' });
    const tab = q.handoff ? 'handoffs' : q.tab;
    let section;
    if (tab === 'handoffs') {
      if (q.handoff) {
        const receipt = await readHandoff(h, ws, id, q.handoff);
        section = (
          <section className={panel + ' space-y-3'}>
            <h2 className="text-xl font-semibold">{receipt.title}</h2>
            <p>已发布文档 · 固定版本 {receipt.version}</p>
            <p className="text-sm">
              接收账号 {receipt.recipient_id} · 有效至 {date(receipt.expires_at)}
            </p>
            <p className="break-all font-mono text-xs text-muted-foreground">SHA-256 · {receipt.body_sha256}</p>
            <Button asChild>
              <Link href={receipt.href}>打开此版本</Link>
            </Button>
          </section>
        );
      } else {
        const list = await handoffDirectory(h, ws, id, q.page);
        section = (
          <>
            <section className={panel}>
              <h2 className="text-lg font-semibold">已发布项目文档</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                交接固定一个已审核发布的版本，仅指定的本项目成员可打开。
              </p>
              <datalist id="studio-recipients">
                {list.members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </datalist>
              <ul className="mt-4 divide-y">
                {list.docs.map((doc) => (
                  <li className="space-y-2 py-3" key={doc.item_id}>
                    <Link className={link} href={referencePath(id, doc.item_id, doc.version)}>
                      {doc.title} · v{doc.version}
                    </Link>
                    <p className="text-xs text-muted-foreground">发布于 {date(doc.published_at)}</p>
                    {list.canShare && (
                      <details>
                        <summary className="cursor-pointer text-sm">交接这个版本</summary>
                        <div className="mt-3">
                          <HandoffControls workspace={ws} item={{ id: doc.item_id, version: doc.version }} />
                        </div>
                      </details>
                    )}
                  </li>
                ))}
              </ul>
              {!list.docs.length && (
                <p className="mt-3 text-sm">
                  {q.page === 1 ? '还没有已审核发布的项目文档。' : '本页没有已发布文档。'}
                </p>
              )}
              <Link className={link} href={'/workbench/library?' + new URLSearchParams({ workspace_id: id })}>
                打开项目资料库
              </Link>
            </section>
            <section className={panel}>
              <h2 className="font-semibold">我的交接记录</h2>
              {list.shares.map((s) => (
                <article key={s.id} className="grid gap-2 border-b py-3 text-sm">
                  <p>
                    {s.title} · v{s.version} · {s.revoked_at ? '已撤销' : s.expired ? '已过期' : '有效'}
                  </p>
                  <p className="text-muted-foreground">
                    接收账号 {s.recipient_id} · 截止 {date(s.expires_at)}
                  </p>
                  {!s.expired && !s.revoked_at && (
                    <>
                      <Link className={link} href={studioHref(id, id, { handoff: s.id })}>
                        只读交接链接
                      </Link>
                      {s.creator_id === list.actorId && <HandoffControls workspace={ws} revokeId={s.id} />}
                    </>
                  )}
                </article>
              ))}
              {!list.shares.length && <p className="mt-2 text-sm">此页没有交接记录。</p>}
            </section>
            {paging(q.page, list.more, (p) => studioHref(id, id, { tab, page: String(p) }))}
          </>
        );
      }
    } else if (tab === 'editor') {
      const history = await getArchiveMessagePage(id, q.page);
      let canRun = await allowed(h, 'agent.run', id);
      if (canRun) {
        try {
          await requireWorkbenchAccess(h, id, 'run');
        } catch (err) {
          if (workbenchError(err).status !== 403) throw err;
          canRun = false;
        }
      }
      section = (
        <>
          <section className={panel}>
            <h2 className="text-lg font-semibold">项目对话</h2>
            {history.rows.map((row) => (
              <article className="mt-3 rounded-lg bg-muted/50 p-3" key={row.id}>
                <p className="text-xs text-muted-foreground">
                  {row.role === 'user' ? '用户' : '经营助手'} · {date(row.createdAt)}
                </p>
                <p className="mt-2 whitespace-pre-wrap break-words text-sm">{row.content}</p>
              </article>
            ))}
            {!history.rows.length && <p className="mt-2 text-sm text-muted-foreground">本页没有已归档的对话。</p>}
          </section>
          {paging(q.page, q.page * 20 < history.total, (p) => studioHref(ws, id, { tab, page: String(p) }))}
          {canRun && (
            <section className={panel}>
              <ProjectForm workspace={ws} project={id} />
            </section>
          )}
        </>
      );
    } else {
      const view = await projectResults(h, ws, id, q.page, q.revision),
        rev = view.result;
      section = (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className={panel}>
              <h2 className="text-sm text-muted-foreground">项目状态</h2>
              <p className="mt-2 text-xl font-semibold">{phaseLabel(project.status)}</p>
              <p className="mt-1 text-xs text-muted-foreground">最近活动 {date(project.lastActiveAt)}</p>
            </div>
            <div className={panel}>
              <h2 className="text-sm text-muted-foreground">最近生成请求</h2>
              <p className="mt-2 text-xl font-semibold">
                {view.latest ? phaseLabel(view.latest.agentMission?.status ?? view.latest.status) : '暂无记录'}
              </p>
              {view.latest && (
                <p className="mt-1 break-all text-xs text-muted-foreground">
                  {date(view.latest.createdAt)} · {view.latest.id}
                </p>
              )}
            </div>
          </div>
          <section className={panel}>
            <h2 className="mb-3 flex items-center gap-2 font-semibold">
              <History size={18} />
              验收版本
            </h2>
            <div className="flex flex-wrap gap-2">
              {view.revisions.map(
                (r) =>
                  r.acceptedReceiptId && (
                    <Link
                      key={r.acceptedReceiptId}
                      className={
                        'rounded-lg border px-3 py-2 text-sm ' +
                        (rev?.receiptId === r.acceptedReceiptId
                          ? 'border-primary/50 bg-primary/10 text-primary'
                          : '')
                      }
                      href={studioHref(ws, id, { revision: r.acceptedReceiptId, page: String(q.page) })}
                    >
                      {date(r.completedAt)} · v{r.candidateVersion}
                    </Link>
                  ),
              )}
            </div>
            {!view.revisions.length && (
              <p className="text-sm text-muted-foreground">
                {view.canRead ? '本页没有可核验的生成版本。' : '当前账号缺少查看项目成果文件的权限。'}
              </p>
            )}
            {(q.page > 1 || view.more) &&
              paging(q.page, view.more, (p) => studioHref(ws, id, { page: String(p) }))}
          </section>
          {rev && (
            <section className={panel + ' space-y-4'}>
              <h2 className="flex items-center gap-2 text-lg font-semibold">
                <FileCheck2 className="text-primary" size={20} />
                已验收成果 · v{rev.version}
              </h2>
              <details className="text-sm">
                <summary className="cursor-pointer">查看验收来源</summary>
                <dl className="mt-3 grid gap-2 break-all text-xs text-muted-foreground">
                  {[
                    ['生成编号', rev.generation],
                    ['请求编号', rev.requestId],
                    ['验收回执', rev.receiptId],
                    ['验收时间', date(rev.acceptedAt)],
                    ['回执摘要', rev.hash],
                  ].map(([k, v]) => (
                    <div key={k}>
                      <dt className="font-medium">{k}</dt>
                      <dd>{v}</dd>
                    </div>
                  ))}
                </dl>
              </details>
              <InspectResult
                key={rev.receiptId}
                workspace={ws}
                project={id}
                revision={rev.receiptId}
                files={rev.files}
                previewAvailable={rev.previewAvailable}
              />
            </section>
          )}
        </>
      );
    }
    return (
      <main className="mx-auto max-w-6xl space-y-5">
        <Link className={link} href={studioHref(ws)}>
          <ArrowLeft className="mr-1 inline size-4" />
          项目工作室
        </Link>
        <header className="flex flex-wrap items-start justify-between gap-4">
          <h1 className="break-words text-3xl font-semibold">{project.name}</h1>
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline">
              <Link prefetch={false} href={chat}>
                <MessageSquare />
                原项目对话
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link prefetch={false} href={archive}>
                成果文件归档
                <ArrowRight />
              </Link>
            </Button>
          </div>
        </header>
        <nav className="flex flex-wrap gap-2 border-b pb-2 text-sm" aria-label="项目工作室视图">
          {(['results', 'editor', 'handoffs'] as const).map((t, i) => (
            <Link
              key={t}
              aria-current={tab === t ? 'page' : undefined}
              className={
                'rounded-lg px-3 py-2 ' + (t === tab ? 'bg-primary/10 font-medium text-primary' : 'hover:bg-muted')
              }
              href={studioHref(t === 'handoffs' ? id : ws, id, { tab: t })}
            >
              {['成果与版本', '对话与生成', '项目交接'][i]}
            </Link>
          ))}
        </nav>
        {section}
      </main>
    );
  } catch (err) {
    const response = workbenchError(err);
    if (response.status === 401) redirect('/login?next=' + encodeURIComponent(studioHref(ws, q.project_id)));
    return (
      <main className={panel}>
        <p role="alert">{(await response.json()).message}</p>
        <Link className={link} href={studioHref(ws)}>
          返回项目列表
        </Link>
      </main>
    );
  }
}
