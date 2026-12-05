import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import {
  BookOpenText,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  History,
  LibraryBig,
  NotebookPen,
  Package,
  Search,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { requireWorkbenchAccess, workbenchError } from '@/lib/workbench/access';
import { browseLibrary, getLibraryDetail } from '@/lib/workbench/library/runtime';
import {
  kindLabels,
  PAGE_SIZE,
  referencePath,
  statusLabels,
  type LibraryKind,
  type LibraryDetail,
} from '@/lib/workbench/library/types';
import { LibraryError, pageOffset, parseVersionLabel } from '@/lib/workbench/library/validation';
import { AssetActions, CopyReference } from './AssetActions';
import { OfferSkill } from './skill-sharing/actions';

export const metadata = { title: '工作区资料库 · Shop Gate' };
export const dynamic = 'force-dynamic';
const icons = { note: NotebookPen, document: FileText, skill: Package, method: BookOpenText };
const selectClass = 'h-9 rounded-md border border-input bg-background px-2 text-sm';

function problem(message: string) {
  return (
    <p role="alert" className="m-6 rounded-lg border bg-card p-4 text-sm">
      {message}
    </p>
  );
}
export default async function LibraryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = await searchParams;
  if (Array.isArray(raw.workspace_id)) return problem('请选择一个工作区。');
  const params = new URLSearchParams(
    Object.entries(raw).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
  );
  const workspace = params.get('workspace_id') || undefined;
  const requestHeaders = await headers();
  let workspaceId: string;
  try {
    workspaceId = (await requireWorkbenchAccess(requestHeaders, workspace, 'read')).workspaceId;
  } catch (e) {
    return problem((await workbenchError(e).json()).error);
  }
  if (!workspace) {
    params.set('workspace_id', workspaceId);
    redirect('/workbench/library?' + params);
  }
  let canEdit = true;
  try {
    await requireWorkbenchAccess(requestHeaders, workspaceId, 'edit');
  } catch (e) {
    const response = workbenchError(e);
    if (response.status !== 403 || params.get('drafts') === '1')
      return problem((await response.json()).error);
    canEdit = false;
  }
  const editing = canEdit && params.get('drafts') === '1';
  const query = (params.get('q') || '').slice(0, 200),
    requestedKind = params.get('kind') || '';
  const kind = Object.hasOwn(kindLabels, requestedKind) ? (requestedKind as LibraryKind) : undefined;
  const filter = params.get('filter_version') || '';
  const id = params.get('id'),
    selected = params.get('version');
  let offset: number, version: number | undefined, selectedVersion: number | undefined;
  try {
    offset = pageOffset(params.get('offset'));
    version = filter ? parseVersionLabel(filter) : undefined;
    selectedVersion = selected ? parseVersionLabel(selected) : undefined;
  } catch (error) {
    if (error instanceof LibraryError) return problem(error.message);
    throw error;
  }
  const [list, requestedDetail] = await Promise.all([
    browseLibrary(workspaceId, { query, kind, version, editing, offset }),
    id
      ? getLibraryDetail(workspaceId, id, editing, selectedVersion).catch((e) => {
          if (e instanceof LibraryError && e.status === 404) return null;
          throw e;
        })
      : null,
  ]);
  const first = list.entries[0];
  const detail =
    !id && first ? await getLibraryDetail(workspaceId, first.id, editing, first.version) : requestedDetail;
  let canShare = false;
  if (canEdit && detail?.kind === 'skill' && detail.id.startsWith('skill-')) {
    try {
      await requireWorkbenchAccess(requestHeaders, workspaceId, 'deliver');
      canShare = true;
    } catch (error) {
      const response = workbenchError(error);
      if (response.status !== 403) return problem((await response.json()).error);
    }
  }
  function href(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    return '/workbench/library?' + next;
  }
  return (
    <section className="mx-auto w-full max-w-7xl space-y-5 text-foreground">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <LibraryBig aria-hidden className="mt-1 size-7 text-primary" />
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">工作区资料库</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              查阅经营方法与技能，管理可供 Agent 和工作流引用的知识版本。
            </p>
          </div>
        </div>
        {canEdit && (
          <Button variant="outline" size="sm" asChild>
            <Link href={href({ drafts: editing ? null : '1', id: null, version: null, offset: null })}>
              {editing ? '浏览已发布资料' : '管理草稿与发布'}
            </Link>
          </Button>
        )}
      </header>
      {canEdit && (
        <Link
          className="inline-flex text-sm text-primary underline"
          href={'/workbench/library/skill-sharing?' + new URLSearchParams({ workspace_id: workspaceId })}
        >
          工作区技能分享
        </Link>
      )}
      {editing && <AssetActions key={workspaceId} workspaceId={workspaceId} />}
      <form
        action="/workbench/library"
        className="flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3"
      >
        <input type="hidden" name="workspace_id" value={workspaceId} />
        {editing && <input type="hidden" name="drafts" value="1" />}
        <Input
          aria-label="关键词"
          name="q"
          defaultValue={query}
          maxLength={200}
          placeholder="搜索标题、正文或文件名"
          className="min-w-48 flex-1"
        />
        <select aria-label="资料类型" name="kind" defaultValue={kind || ''} className={selectClass}>
          <option value="">全部类型</option>
          {Object.entries(kindLabels).map(([k, label]) => (
            <option key={k} value={k}>
              {k === 'skill' ? '技能' : label}
            </option>
          ))}
        </select>
        <Input
          name="filter_version"
          defaultValue={filter}
          aria-label="筛选版本"
          placeholder="版本号"
          maxLength={15}
          className="w-24"
        />
        <Button type="submit" variant="secondary">
          <Search />
          搜索
        </Button>
      </form>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(18rem,0.85fr)_minmax(0,1.5fr)]">
        <div className="overflow-hidden rounded-xl border bg-card">
          <h2 className="border-b px-4 py-3 text-sm font-semibold">
            {editing ? '全部资料与草稿' : '已发布资料'}
          </h2>
          {list.entries.length === 0 && (
            <p className="p-4 text-sm text-muted-foreground">没有符合条件的资料。</p>
          )}
          <ul className="divide-y">
            {list.entries.map((entry) => {
              const Icon = icons[entry.kind];
              return (
                <li key={entry.id}>
                  <Link
                    aria-current={detail?.id === entry.id ? 'true' : undefined}
                    className={
                      'block space-y-1.5 p-4 hover:bg-muted/60 ' +
                      (detail?.id === entry.id ? 'bg-primary/5' : '')
                    }
                    href={href({ id: entry.id, version: String(entry.version) })}
                    scroll={false}
                  >
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Icon className="size-4 text-primary" />
                      {entry.id.startsWith('shared-skill-') ? '导入技能' : kindLabels[entry.kind]} · v
                      {entry.versionLabel} · {statusLabels[entry.status]}
                    </span>
                    <strong className="block break-words text-sm font-medium">{entry.title}</strong>
                    <p className="line-clamp-2 break-words text-xs leading-5 text-muted-foreground">
                      {entry.text}
                    </p>
                  </Link>
                </li>
              );
            })}
          </ul>
          {(offset > 0 || list.hasMore) && (
            <nav aria-label="资料分页" className="flex gap-3 border-t p-3 text-sm">
              {offset > 0 && (
                <Link
                  className="flex items-center"
                  href={href({ offset: String(Math.max(0, offset - PAGE_SIZE)) })}
                >
                  <ChevronLeft size={16} />
                  上一页
                </Link>
              )}
              {list.hasMore && (
                <Link
                  className="ml-auto flex items-center"
                  href={href({ offset: String(offset + PAGE_SIZE) })}
                >
                  下一页
                  <ChevronRight size={16} />
                </Link>
              )}
            </nav>
          )}
        </div>
        {detail ? (
          <Detail
            key={detail.id + detail.version}
            item={detail}
            workspaceId={workspaceId}
            editing={editing}
            canShare={canShare}
            href={href}
          />
        ) : id ? (
          problem('当前工作区没有可查看的这个版本。')
        ) : null}
      </div>
    </section>
  );
}
function Detail({
  item,
  workspaceId,
  editing,
  canShare,
  href,
}: {
  item: LibraryDetail;
  workspaceId: string;
  editing: boolean;
  canShare: boolean;
  href: (changes: Record<string, string | null>) => string;
}) {
  const reference = referencePath(workspaceId, item.id, item.version);
  const download =
    '/api/workbench/library/' +
    encodeURIComponent(item.id) +
    '/download?' +
    new URLSearchParams({
      workspace_id: workspaceId,
      version: String(item.version),
      ...(editing && { drafts: '1' }),
    });
  const editable =
    editing &&
    (['note', 'document'].includes(item.kind) ||
      (item.id.startsWith('shared-skill-') && item.status !== 'published')) &&
    item.version === item.versions[0]?.version;
  return (
    <article className="min-w-0 space-y-4 rounded-xl border bg-card p-5">
      <header className="space-y-2">
        <p className="text-xs font-medium text-primary">
          {item.id.startsWith('shared-skill-') ? '导入技能' : kindLabels[item.kind]} · v{item.versionLabel} ·{' '}
          {statusLabels[item.status]}
        </p>
        <h2 className="break-words text-xl font-semibold">{item.title}</h2>
        <p className="break-all text-xs leading-5 text-muted-foreground">来源　{item.source}</p>
      </header>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" asChild>
          <a href={download} download>
            <Download />
            下载文本
          </a>
        </Button>
        {item.status === 'published' && <CopyReference path={reference} />}
      </div>
      <pre className="max-h-[32rem] overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-muted/50 p-4 font-sans text-sm leading-7">
        {item.text}
      </pre>
      {canShare && item.kind === 'skill' && item.status === 'published' && item.packageSha256 && (
        <OfferSkill
          workspaceId={workspaceId}
          skillId={item.id}
          version={item.version}
          digest={item.packageSha256}
        />
      )}
      {item.id.startsWith('shared-skill-') && (
        <a
          className="text-sm text-primary underline"
          download
          href={
            '/api/workbench/library/skill-sharing/package?' +
            new URLSearchParams({ workspace_id: workspaceId, id: item.id, ...(editing && { drafts: '1' }) })
          }
        >
          下载导入的完整技能包
        </a>
      )}
      {editable && <AssetActions workspaceId={workspaceId} item={item} />}
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <History size={16} />
        版本记录
      </h3>
      <ol className="divide-y">
        {item.versions.map((v) => (
          <li key={v.version} className="space-y-1 py-2">
            <Link
              className="text-sm font-medium text-primary hover:underline"
              href={href({ id: item.id, version: String(v.version) })}
              scroll={false}
            >
              v{v.versionLabel} · {v.title}
            </Link>
            <p className="break-words text-xs leading-5 text-muted-foreground">
              {statusLabels[v.status]} · {v.createdAt.slice(0, 10)} · 作者 {v.author}
              {v.reviewer && ` · 审核 ${v.reviewer}（${v.reviewedAt?.slice(0, 10)}）`}
              {v.publisher && ` · 发布 ${v.publisher}（${v.publishedAt?.slice(0, 10)}）`}
            </p>
          </li>
        ))}
      </ol>
    </article>
  );
}
