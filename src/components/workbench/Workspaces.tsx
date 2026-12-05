'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { ArrowUpRight, Bot, CalendarClock, Check, FolderOpen, Users, Workflow } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { workbenchHref } from '@/lib/workbench/navigation';

type Space = { id: string; name: string; role: 'owner' | 'editor' | 'viewer' };
type Directory = {
  rows: Space[];
  active: { id: string; name: string } | null;
  total: number;
  personal: string;
};
const roles = { owner: '负责人', editor: '可编辑', viewer: '可查看' };
const actions = [
  {
    path: '/workbench/agents',
    title: '配置 Agent',
    desc: '选择模型、工具与可用知识，发布供团队使用的版本。',
    icon: Bot,
  },
  {
    path: '/workbench/flows',
    title: '编排协作流程',
    desc: '连接助手与人工复核步骤，查看每次任务的结果。',
    icon: Workflow,
  },
  {
    path: '/workbench/automation',
    title: '安排定时交付',
    desc: '选择流程、执行时间与接收渠道，检查交付记录。',
    icon: CalendarClock,
  },
];

export function Workspaces() {
  const params = useSearchParams();
  const router = useRouter();
  const current = params?.get('workspace_id') ?? null;
  const [q, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [reload, setReload] = useState(0);
  const [directory, setDirectory] = useState<Directory>();
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setDirectory(undefined);
    setError('');
    void fetch(
      '/api/workbench/spaces?' +
        new URLSearchParams({ q: search, page: String(page), ...(current && { selected: current }) }),
      { signal: controller.signal, cache: 'no-store' },
    )
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok) throw new Error(data.message || '无法读取项目。');
        return data;
      })
      .then((data) => {
        if (!controller.signal.aborted) setDirectory(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [page, search, reload, current]);
  function select(workspace: string | null) {
    router.push(workbenchHref('/workbench', workspace), { scroll: false });
  }
  async function create(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || creating) return;
    setCreating(true);
    setError('');
    const id = 'project-' + crypto.randomUUID();
    try {
      const r = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shopgate-request': 'same-origin' },
        body: JSON.stringify({ projectId: id, name: name.trim() }),
      });
      if (!r.ok) {
        const failure = await r.json();
        throw new Error(failure.error?.message || failure.message || '无法创建项目，请检查权限和额度。');
      }
      setName('');
      setQuery('');
      setSearch('');
      setPage(1);
      setReload((v) => v + 1);
      select(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : '暂时无法创建项目。');
    } finally {
      setCreating(false);
    }
  }
  const active = directory?.active;
  const personal = !current || current === directory?.personal;
  return (
    <>
      <h1 className="text-3xl font-semibold tracking-tight">工作空间</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {personal ? '当前使用个人空间。' : active ? '当前使用共享项目「' + active.name + '」。' : ''}
        新建的助手、流程和资料归属当前空间。
      </p>
      <div className="mt-6 grid gap-3 md:grid-cols-3">
        {actions.map(({ icon: Icon, ...a }) => (
          <Link
            key={a.path}
            href={workbenchHref(a.path, current)}
            className="group rounded-xl border bg-card p-5 shadow-sm hover:border-primary/50"
          >
            <span className="flex items-center justify-between text-primary">
              <Icon size={23} />
              <ArrowUpRight size={16} />
            </span>
            <h2 className="mt-5 font-semibold">{a.title}</h2>
            <p className="mt-1.5 text-sm leading-6 text-muted-foreground">{a.desc}</p>
          </Link>
        ))}
      </div>
      <section className="mt-8 rounded-xl border bg-card p-5" aria-labelledby="space-directory">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h2 id="space-directory" className="text-lg font-semibold">
            选择空间
          </h2>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              setSearch(q.trim());
              setPage(1);
            }}
          >
            <input
              aria-label="项目名称"
              placeholder="搜索项目名称"
              value={q}
              onChange={(e) => setQuery(e.target.value)}
              className="min-w-0 rounded-lg border bg-background px-3 text-sm"
            />
            <Button variant="outline" size="sm">
              搜索
            </Button>
          </form>
        </div>
        {error && (
          <p role="alert" className="mt-3 text-destructive">
            {error}{' '}
            <button className="underline" onClick={() => setReload((x) => x + 1)}>
              重新读取
            </button>
          </p>
        )}
        <ul className="mt-4 divide-y">
          <li className="flex items-center gap-3 py-3">
            <FolderOpen size={18} aria-hidden />
            <span className="flex-1">个人空间</span>
            <Button size="sm" variant="ghost" disabled={personal} onClick={() => select(null)}>
              {personal ? (
                <>
                  <Check size={15} />
                  当前空间
                </>
              ) : (
                '切换'
              )}
            </Button>
          </li>
          {directory?.rows.map((space) => (
            <li key={space.id} className="flex items-center gap-3 py-3">
              <Users size={17} aria-hidden />
              <span className="min-w-0 flex-1 break-words">{space.name}</span>
              <span className="text-xs text-muted-foreground">{roles[space.role]}</span>
              <Button
                size="sm"
                variant="ghost"
                disabled={current === space.id}
                onClick={() => select(space.id)}
              >
                {current === space.id ? '当前空间' : '切换'}
              </Button>
            </li>
          ))}
        </ul>
        {!directory && !error && (
          <p role="status" className="py-3 text-sm text-muted-foreground">
            正在读取共享项目…
          </p>
        )}
        {directory?.total === 0 && (
          <p className="py-3 text-sm text-muted-foreground">
            {search ? '没有匹配的项目。' : '还没有可访问的共享项目。'}
          </p>
        )}
        {directory && directory.total > 20 && (
          <div className="mt-2 flex items-center gap-3 text-sm">
            <Button variant="outline" disabled={page === 1} onClick={() => setPage((p) => p - 1)}>
              上一页
            </Button>
            {page} / {Math.ceil(directory.total / 20)}
            <Button
              variant="outline"
              disabled={page * 20 >= directory.total}
              onClick={() => setPage((p) => p + 1)}
            >
              下一页
            </Button>
          </div>
        )}
        <details className="mt-4 border-t pt-3">
          <summary className="cursor-pointer text-sm font-medium">新建共享项目</summary>
          <form onSubmit={create} className="mt-3 flex flex-wrap gap-2">
            <input
              required
              maxLength={120}
              aria-label="新项目名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="输入项目名称"
              className="rounded-lg border bg-background px-3"
            />
            <Button disabled={creating || !name.trim()}>{creating ? '正在创建…' : '创建项目'}</Button>
          </form>
        </details>
      </section>
      {!personal && current && <SpaceMembers key={current} workspace={current} />}
    </>
  );
}

function SpaceMembers({ workspace }: { workspace: string }) {
  const [members, setMembers] = useState<
    Array<{ user: { id: string; name: string; email: string }; role: string }>
  >([]);
  const [ownerId, setOwnerId] = useState('');
  const [confirmRemoval, setConfirmRemoval] = useState<string>();
  const [message, setMessage] = useState(''),
    [email, setEmail] = useState(''),
    [role, setRole] = useState('viewer'),
    [refresh, setRefresh] = useState(0),
    [allowed, setAllowed] = useState(false),
    [busy, setBusy] = useState(false);
  const url = '/api/projects/' + encodeURIComponent(workspace) + '/members';
  useEffect(() => {
    const controller = new AbortController();
    setAllowed(false);
    setMessage('');
    void fetch(url, { signal: controller.signal, cache: 'no-store' })
      .then(async (r) => {
        if (!r.ok) {
          if (r.status === 403 || r.status === 404) return;
          throw Error('无法读取项目成员。');
        }
        const result = await r.json();
        if (!controller.signal.aborted) {
          setAllowed(true);
          setOwnerId(result.data.ownerId);
          setMembers(result.data?.memberships ?? result.data?.members ?? []);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setMessage(e.message);
      });
    return () => controller.abort();
  }, [url, refresh]);
  async function removeMember(userId: string) {
    if (busy || userId === ownerId || userId !== confirmRemoval) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(url, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', 'x-shopgate-request': 'same-origin' },
        body: JSON.stringify({ userId }),
      });
      if (!response.ok) throw Error('移除未完成，请核对成员权限。');
      setConfirmRemoval(undefined);
      setRefresh((n) => n + 1);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : '无法移除成员。');
    } finally {
      setBusy(false);
    }
  }
  if (!allowed && !message) return null;
  return (
    <section aria-label="项目成员" className="mt-5 rounded-xl border bg-card p-5">
      <h2 className="font-semibold">项目成员</h2>
      {members.map((m) => (
        <div key={m.user.id} className="my-2 flex flex-wrap items-center justify-between gap-2 text-sm">
          <span>
            {m.user.name || m.user.email} ·{' '}
            {m.user.id === ownerId ? roles.owner : (roles[m.role as keyof typeof roles] ?? m.role)}
          </span>
          {m.role !== 'owner' &&
            m.user.id !== ownerId &&
            (confirmRemoval === m.user.id ? (
              <div className="flex items-center gap-2">
                <span>移除后将失去项目访问权。</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setConfirmRemoval(undefined)}
                >
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => removeMember(m.user.id)}
                >
                  确认移除
                </Button>
              </div>
            ) : (
              <button
                className="text-muted-foreground hover:text-destructive"
                onClick={() => setConfirmRemoval(m.user.id)}
              >
                移除成员
              </button>
            ))}
        </div>
      ))}
      {allowed && (
        <form
          className="mt-3 flex flex-wrap gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            setBusy(true);
            setMessage('');
            try {
              const r = await fetch(url, {
                method: 'PUT',
                headers: { 'content-type': 'application/json', 'x-shopgate-request': 'same-origin' },
                body: JSON.stringify({ email, role }),
              });
              const data = await r.json();
              if (!r.ok)
                throw Error(
                  data.error === 'USER_NOT_AVAILABLE'
                    ? '找不到可用的成员账号，请核对邮箱。'
                    : data.error === 'PROJECT_OWNER_PROTECTED'
                      ? '负责人权限随项目所有权确定。'
                      : data.message || '无法保存成员。',
                );
              setEmail('');
              setRefresh((n) => n + 1);
            } catch (e) {
              setMessage(e instanceof Error ? e.message : '无法保存成员。');
            } finally {
              setBusy(false);
            }
          }}
        >
          <input
            required
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-label="成员账号邮箱"
            placeholder="已有账号的邮箱"
            className="rounded-lg border bg-background px-3"
          />
          <select
            aria-label="成员权限"
            value={role}
            onChange={(e) => setRole(e.target.value)}
            className="rounded-lg border bg-background px-2"
          >
            <option value="viewer">可查看</option>
            <option value="editor">可编辑</option>
          </select>
          <Button disabled={busy}>保存成员</Button>
        </form>
      )}
      {message && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {message}
        </p>
      )}
    </section>
  );
}
