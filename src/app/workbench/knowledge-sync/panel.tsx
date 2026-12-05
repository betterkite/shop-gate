'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import type { bindingStatus } from '@/lib/workbench/knowledge-sync/bindings';
import type {
  directoryForAgent,
  KnowledgeHit,
  readAgentKnowledgeSource,
} from '@/lib/workbench/knowledge-sync/query';

type Scope = { workspaceId: string; agentId: string };
type Choice = { id: string; label: string };
type Branches = Awaited<ReturnType<typeof bindingStatus>>;
type Directory = Awaited<ReturnType<typeof directoryForAgent>>;
type Source = Awaited<ReturnType<typeof readAgentKnowledgeSource>>;
const field = 'rounded-md border bg-background px-3 py-2 text-sm';
const button = 'text-sm text-primary underline disabled:opacity-50';

async function api<T>(path: string, params: URLSearchParams, body?: object): Promise<T> {
  const result = await fetch('/api/workbench/knowledge-sync' + path + '?' + params, {
    cache: 'no-store',
    ...(body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const reply = await result.json();
  if (!result.ok) throw new Error(reply.error || '知识库请求失败。');
  return reply.data;
}
const messageOf = (error: unknown) => (error instanceof Error ? error.message : '请求未完成，请稍后重试。');

export function BranchControls({
  workspaceId,
  agentId,
  branches,
  bindings,
}: Scope & {
  branches: (Choice & { revision: string })[];
  bindings: Branches;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const choices = branches.filter((branch) => !bindings.some((row) => row.branchId === branch.id));

  async function mutate(data: object) {
    setBusy(true);
    setMessage('');
    try {
      const result = await api<{ status?: string; error?: string }>(
        '',
        new URLSearchParams({ workspace_id: workspaceId }),
        { ...data, agentId },
      );
      const states: Record<string, string> = {
        pending: '本页目录已保存，后台会继续同步。',
        complete: '目录检查完成。',
        busy: '后台正在处理这个分支。',
        superseded: '分支授权已变更。',
      };
      setMessage(result.error ?? states[result.status ?? ''] ?? '分支授权已更新。');
      router.refresh();
    } catch (error) {
      setMessage(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  function bind(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = new FormData(event.currentTarget).get('branch');
    const branch = choices.find((item) => item.id === id);
    if (branch) void mutate({ action: 'bind', branchId: branch.id, revision: branch.revision });
  }
  return (
    <section className="space-y-4 rounded-xl border bg-card p-5">
      <h2 className="text-lg font-semibold">飞书分支授权</h2>
      {choices.length > 0 && (
        <form onSubmit={bind} className="flex flex-wrap items-center gap-2">
          <select aria-label="工作区获准绑定的分支" className={field} name="branch">
            {choices.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
          <Button disabled={busy} size="sm">
            绑定到当前助手
          </Button>
        </form>
      )}
      {!branches.length && (
        <p className="text-sm text-muted-foreground">当前工作区尚未登记可绑定的飞书 Wiki 分支。</p>
      )}
      {bindings.length > 0 && (
        <ul className="divide-y">
          {bindings.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="space-y-1">
                <strong className="text-sm">{item.label}</strong>
                <p className="text-xs text-muted-foreground">
                  {item.current
                    ? item.pending
                      ? '分批同步中'
                      : item.checked
                        ? '已检查'
                        : '等待首次检查'
                    : '授权已变更'}
                  {' · '}
                  {item.nodes} 个目录节点
                  {item.checked &&
                    ' · 最近完成 ' +
                      new Date(item.checked).toISOString().replace('T', ' ').slice(0, 16) +
                      ' UTC'}
                </p>
                {item.error && <p className="text-sm text-destructive">{item.error}</p>}
              </div>
              <div className="flex gap-3">
                <Button
                  disabled={busy || !item.current}
                  variant="outline"
                  size="sm"
                  onClick={() => void mutate({ action: 'refresh', bindingId: item.id })}
                >
                  刷新目录
                </Button>
                <button
                  disabled={busy}
                  className={button}
                  onClick={() => void mutate({ action: 'revoke', bindingId: item.id })}
                >
                  解除绑定
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      {bindings.length > 0 && (
        <p className="text-xs text-muted-foreground">
          后台每天检查一次。目录按页更新，完整检查后显示新增、改名和已移除的节点。
        </p>
      )}
    </section>
  );
}

export function KnowledgeBrowser({ workspaceId, agentId, branches }: Scope & { branches: Choice[] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [hits, setHits] = useState<KnowledgeHit[] | null>(null);
  const [folder, setFolder] = useState<{
    binding: string;
    parents: string[];
    offset: number;
    page: Directory;
  } | null>(null);
  const [source, setSource] = useState<Source | null>(null);
  const params = (more: Record<string, string>) =>
    new URLSearchParams({ workspace_id: workspaceId, agent_id: agentId, ...more });
  async function perform(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    setSource(null);
    try {
      await work();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }
  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = String(new FormData(event.currentTarget).get('q') ?? '').trim();
    if (!query) return;
    void perform(async () => {
      setHits(null);
      setFolder(null);
      const data = await api<{ hits: KnowledgeHit[] }>('/query', params({ q: query }));
      setHits(data.hits);
    });
  }
  function browse(binding: string, parents: string[] = [], offset = 0) {
    void perform(async () => {
      setHits(null);
      const parent = parents.at(-1);
      const page = await api<Directory>(
        '/directory',
        params({ binding_id: binding, offset: String(offset), ...(parent && { parent }) }),
      );
      setFolder({ binding, parents, offset, page });
    });
  }
  function read(binding: string, node: string) {
    void perform(async () => {
      setSource(await api<Source>('/source', params({ binding_id: binding, node })));
    });
  }
  return (
    <section className="space-y-4 rounded-xl border bg-card p-5" aria-busy={busy}>
      <h2 className="text-lg font-semibold">查询助手知识</h2>
      <form onSubmit={search} className="flex gap-2">
        <input
          className={field + ' min-w-0 flex-1'}
          aria-label="查询已发布资料与飞书目录标题"
          name="q"
          required
          maxLength={512}
          placeholder="搜索已发布资料或飞书目录标题"
        />
        <Button disabled={busy} size="sm">
          查询
        </Button>
      </form>
      {branches.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span>浏览分支</span>
          {branches.map((branch) => (
            <button className={button} key={branch.id} disabled={busy} onClick={() => browse(branch.id)}>
              {branch.label}
            </button>
          ))}
        </div>
      )}
      {busy && (
        <p role="status" className="text-sm">
          正在读取…
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {hits && (
        <ul className="divide-y">
          {!hits.length && <li className="text-sm text-muted-foreground">没有匹配的知识来源。</li>}
          {hits.map((hit) => (
            <li key={hit.reference} className="space-y-1 py-2">
              {hit.kind === 'library' ? (
                <Link className={button} href={hit.reference}>
                  {hit.title}
                </Link>
              ) : (
                <button
                  className={button}
                  disabled={busy}
                  onClick={() => read(hit.bindingId!, hit.nodeToken!)}
                >
                  {hit.title || '无标题节点'}
                </button>
              )}
              <p className="text-xs text-muted-foreground">
                {hit.kind === 'library' ? '已发布资料 · v' + hit.version : '授权飞书 Wiki'}
              </p>
              {hit.text && <p className="line-clamp-3 text-sm">{hit.text}</p>}
            </li>
          ))}
        </ul>
      )}
      {folder && (
        <div className="space-y-2 rounded-lg border p-3">
          <h3 className="font-medium">{branches.find((item) => item.id === folder.binding)?.label}目录</h3>
          {folder.parents.length > 0 && (
            <button
              className={button}
              disabled={busy}
              onClick={() => browse(folder.binding, folder.parents.slice(0, -1))}
            >
              返回上一级
            </button>
          )}
          {!folder.page.nodes.length && (
            <p className="text-sm text-muted-foreground">当前目录暂无已同步节点。</p>
          )}
          <ul className="divide-y">
            {folder.page.nodes.map((node) => (
              <li className="flex flex-wrap items-center justify-between gap-3 py-2" key={node.token}>
                <button className={button} disabled={busy} onClick={() => read(folder.binding, node.token)}>
                  {node.title || '无标题节点'}
                </button>
                {node.hasChildren && (
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() => browse(folder.binding, [...folder.parents, node.token])}
                  >
                    查看子目录
                  </button>
                )}
              </li>
            ))}
          </ul>
          <div className="flex gap-3">
            {folder.offset > 0 && (
              <button
                className={button}
                disabled={busy}
                onClick={() => browse(folder.binding, folder.parents, Math.max(0, folder.offset - 25))}
              >
                上一页
              </button>
            )}
            {folder.page.nextOffset !== null && (
              <button
                className={button}
                disabled={busy}
                onClick={() => browse(folder.binding, folder.parents, folder.page.nextOffset!)}
              >
                下一页
              </button>
            )}
          </div>
        </div>
      )}
      {source && (
        <article className="space-y-3 rounded-lg border p-4">
          <h3 className="font-medium">{source.title || '无标题节点'}</h3>
          <a className={button} href={source.url} rel="noopener noreferrer" target="_blank">
            打开飞书原文
          </a>
          {source.text === null ? (
            <p className="text-sm text-muted-foreground">请在飞书查看此类型的原文。</p>
          ) : (
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words font-sans text-sm leading-6">
              {source.text || '正文为空。'}
            </pre>
          )}
        </article>
      )}
    </section>
  );
}
