'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { Cable, Database, Inbox, RefreshCw, Send } from 'lucide-react';
import { OpenApiCatalog, OperationParameters } from './openapi-catalog';
import { Button } from '@/components/ui/button';
import { businessAdapter, adapterLabels, connectionQuery, type ConnectionCursors, type ConnectionFeed, type CatalogItem, type Binding, type ConnectionDashboard, type Health } from '@/lib/workbench/connections/types';

const healthLabels: Record<Health, string> = {
  unchecked: '尚未检查', configured: '配置就绪', healthy: '最近检查正常', failed: '最近检查失败', unknown: '投递待核对',
};
const statuses: Record<string, string> = { pending: '处理中', succeeded: '已完成', failed: '失败', unknown: '待核对' };
const kinds = { read: '读取', deliver: '投递', discover: '检查' };
const date = (iso: string) => new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai',
}).format(new Date(iso));
const section = 'rounded-xl border bg-card p-5 shadow-sm';
type Props = { canManageBusiness:boolean; workspaceId: string; actorId: string; initial: ConnectionDashboard; cursors: ConnectionCursors; tab: ConnectionFeed };

class RequestFailure extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}
async function api<T>(workspaceId: string, path = '', method = 'GET', body?: object, cursors: ConnectionCursors = {}): Promise<T> {
  const response = await fetch('/api/workbench/connections' + path + '?' + connectionQuery(workspaceId, cursors), {
    method, cache: 'no-store', credentials: 'same-origin',
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const envelope = await response.json();
  if (!response.ok || !envelope.success) throw new RequestFailure(envelope.message || '请求未完成，请刷新查看操作记录。', envelope.code);
  return envelope.data;
}

async function draftKey(parts: string[]) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)));
  return 'shopgate:connection-draft:' + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function ConnectionsPanel({ workspaceId, actorId, initial, cursors, tab, canManageBusiness }: Props) {
  const router = useRouter();
  // Client refreshes belong to the page that requested them, including after Back/Forward navigation.
  const [refreshed, setRefreshed] = useState<{ source: ConnectionDashboard; value: ConnectionDashboard } | null>(null);
  const data = refreshed?.source === initial ? refreshed.value : initial;
  const [selected, select] = useState(initial.connections.find(c => c.current)?.id ?? '');
  const [input, setInput] = useState(initial.connections.find(c => c.id === selected)?.openapi ? '{}' : '');
  const [output, setOutput] = useState('');
  const [notice, setNotice] = useState('');
  const [uncertainDraft, setUncertainDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const binding = data.connections.find(c => c.id === selected);
  const refresh = async () => setRefreshed({ source: initial, value: await api<ConnectionDashboard>(workspaceId, '', 'GET', undefined, cursors) });
  function historyHref(feed: ConnectionFeed, position = cursors[feed]) {
    return '/workbench/connections?' + connectionQuery(workspaceId, { ...cursors, [feed]: position }, feed);
  }
  function choose(id: string, bound = data.connections.find(c => c.id === id)) { select(id); setInput(bound?.openapi ? '{}' : ''); setOutput(''); setUncertainDraft(''); }
  async function action(task?: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true); setNotice('');
    try { await task?.(); } catch (error) {
      setNotice(error instanceof Error ? error.message : '连接操作未完成。');
    } finally {
      try { await refresh(); } catch { setNotice(previous => [previous, '记录暂未刷新，请稍后刷新。'].filter(Boolean).join(' ')); }
      busyRef.current = false; setBusy(false);
    }
  }
  function bind(item: CatalogItem) {
    const bound = data.connections.find(c => c.catalogId === item.id && c.current);
    if (bound) return choose(bound.id);
    void action(async () => {
      const added = await api<Binding>(workspaceId, '', 'POST', { catalog_id: item.id, expected_revision: item.openapi?.revision });
      choose(added.id, added);
    });
  }
  async function invoke(b: Binding) {
    const send = b.capability === 'deliver';
    const submittedFrom = window.location.href;
    const key = await draftKey([workspaceId, actorId, b.id, input]);
    const op = send ? (sessionStorage.getItem(key) || crypto.randomUUID()) : crypto.randomUUID();
    if (send) sessionStorage.setItem(key, op);
    setOutput('');
    try {
      const result = await api<{ text?: string; receipt?: string }>(workspaceId, '/' + b.id + '/' + b.capability,
        'POST', { operation_id: op, ...(send ? { text: input } : { input }) });
      if (send) {
        sessionStorage.removeItem(key); setUncertainDraft(''); setInput('');
        setOutput('投递回执 ' + result.receipt);
        const feed = b.adapter === 'inbox' ? 'inbox' : 'activity';
        if (window.location.href === submittedFrom && (tab !== feed || cursors[feed])) {
          router.replace(historyHref(feed, ''), { scroll: false });
        }
      } else setOutput(result.text ?? '');
    } catch (error) {
      // A lost browser response can follow a committed delivery. Keep its operation id for replay.
      if (send && error instanceof RequestFailure && error.code === 'DELIVERY_REJECTED') {
        sessionStorage.removeItem(key);
        setUncertainDraft('');
      } else if (send && (!(error instanceof RequestFailure) || error.code === 'DELIVERY_UNKNOWN')) {
        setUncertainDraft(key);
        throw new Error('回执待核实。再次提交相同内容会查询原操作，请先在目标渠道核对。');
      }
      throw error;
    }
  }

  return <div className="mx-auto w-full max-w-6xl space-y-5">
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div><div className="flex items-center gap-2"><Cable className="size-6 text-primary" /><h1 className="text-2xl font-bold">连接管理</h1></div>
        <p className="mt-2 text-sm text-muted-foreground">绑定当前工作区可用的数据源、只读工具与消息渠道。</p></div>
      <Button variant="outline" disabled={busy} onClick={() => void action()}><RefreshCw />刷新记录</Button>
    </header>
    {notice && <p role="alert" className="rounded-lg border bg-accent px-4 py-3 text-sm">{notice}</p>}
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <section className={section}><h2 className="mb-3 font-semibold">可用目录</h2>
        <ul className="divide-y">{data.catalog.filter(item => item.adapter !== 'openapi').map(item => {
          const bound = data.connections.find(c => c.catalogId === item.id && c.current);
          const Icon = item.capability === 'read' ? Database : Send;
          return <li key={item.id} className="flex items-center gap-3 py-3">
            <Icon className="size-4 shrink-0 text-primary" /><div className="min-w-0 flex-1"><div className="break-words font-medium">{item.label}</div>
              <div className="mt-0.5 text-xs text-muted-foreground">{adapterLabels[item.adapter]} · {item.ready ? (item.capability === 'read' ? '只读' : '投递') : '等待运维配置'}</div></div>
            <Button size="sm" variant={bound ? 'ghost' : 'outline'} disabled={busy || !item.ready || (!bound && businessAdapter(item.adapter) && !canManageBusiness)} onClick={() => bind(item)}>{bound ? '查看绑定' : '绑定'}</Button></li>;
        })}</ul>
        <OpenApiCatalog canRegister={canManageBusiness} data={data} busy={busy} bind={bind} />
      </section>
      <section className={section}><h2 className="mb-3 font-semibold">工作区绑定</h2>
        {!data.connections.length ? <p className="text-sm text-muted-foreground">从目录选择一个目标，绑定后可读取数据或投递消息。</p> : <>
          <label className="block text-xs text-muted-foreground" htmlFor="binding-selection">选择连接</label>
          <select id="binding-selection" className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm" disabled={busy}
            value={selected} onChange={e => choose(e.target.value)}>
            {!binding && <option value="">请选择连接</option>}
            {data.connections.map(b => <option key={b.id} value={b.id}>{b.name}{!b.current ? ' · 配置已变更' : !b.enabled ? ' · 已停用' : ''}</option>)}
          </select>
          {binding && <>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-medium">{binding.enabled ? '已启用' : '已停用'} · {healthLabels[binding.health]}</div>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={busy || !binding.enabled || !binding.current || !binding.ready}
                  onClick={() => void action(async () => {
                    const res = await api<{ method: string }>(workspaceId, '/' + binding.id + '/discover', 'POST', { operation_id: crypto.randomUUID() });
                    setOutput((binding.capability === 'deliver' ? '投递配置就绪' : '读取方法就绪') + ' · ' + res.method);
                  })}>检查连接</Button>
                <Button size="sm" variant="outline" disabled={busy || (businessAdapter(binding.adapter) && !canManageBusiness) || (!binding.enabled && (!binding.current || !binding.ready))}
                  onClick={() => void action(async () => {
                    await api(workspaceId, '/' + binding.id, 'PATCH', { enabled: !binding.enabled }); setOutput('');
                  })}>{binding.enabled ? '停用' : '启用'}</Button>
              </div>
            </div>
            <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
              {binding.identityLabel && <><dt className="text-muted-foreground">授权身份</dt><dd>{binding.identityLabel}</dd></>}
              <dt className="text-muted-foreground">绑定编号</dt><dd className="break-all font-mono">{binding.id}</dd>
              <dt className="text-muted-foreground">声明方法</dt><dd className="break-all font-mono">{binding.method || '配置已移除'}</dd>
              {binding.checkedAt && <><dt className="text-muted-foreground">最近检查</dt><dd>{date(binding.checkedAt)}</dd></>}
            </dl>
            {binding.enabled && binding.current && binding.ready && <form className="mt-5 space-y-2 border-t pt-4" onSubmit={event => {
              event.preventDefault(); void action(() => invoke(binding));
            }}>
              <label htmlFor="connection-input" className="text-sm font-medium">{binding.openapi ? '操作参数（JSON 对象）' : binding.capability === 'deliver' ? '消息正文' : '查询内容'}</label>
              {binding.openapi && <OperationParameters details={binding.openapi} />}
               {binding.arguments && <p className="text-sm text-muted-foreground">以 JSON 对象填写参数。{binding.arguments.map(a=>a.name+'（'+(a.required?'必填':'可选')+'）').join('、') || '此操作使用空对象 {}。'}</p>}
              {binding.adapter==='table-runner' && <p className="text-sm text-muted-foreground">以 JSON 填写表头和行数据，例如 <code>{'{"columns":["商品","件数"],"rows":[["水杯",3],["纸巾",5]]}'}</code>。运行后可查看各列的空值数和数值范围。</p>}
              <textarea id="connection-input"  required disabled={busy} rows={3} value={input} onChange={e => { setInput(e.target.value); setUncertainDraft(''); }}
                className="block w-full rounded-md border bg-background px-3 py-2 text-sm" />
              <Button size="sm" disabled={busy || !input.trim()}>{binding.capability === 'deliver' ? '投递至' + binding.name : '执行读取'}</Button>
              {uncertainDraft && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => {
                sessionStorage.removeItem(uncertainDraft);
                setUncertainDraft(''); setNotice('已准备新的投递操作，请核对正文后提交。');
              }}>已核实未送达，准备重新投递</Button>}
            </form>}
            {output && <pre role="status" className="mt-3 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-sm">{output}</pre>}
          </>}
        </>}
      </section>
    </div>
    <section className={section}><div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <nav aria-label="连接记录" className="flex gap-2">
        {(['inbox', 'activity'] as const).map(feed => <Button key={feed} size="sm" variant={tab === feed ? 'secondary' : 'ghost'} asChild>
          <Link href={historyHref(feed)} scroll={false} prefetch={false} aria-current={tab === feed ? 'page' : undefined}>
            {feed === 'inbox' ? <><Inbox />内部收件箱</> : '最近操作'}
          </Link>
        </Button>)}
      </nav>
      <nav aria-label={tab === 'inbox' ? '收件箱分页' : '操作历史分页'} className="flex flex-wrap items-center gap-2">
        {cursors[tab] && <Button asChild size="sm" variant="ghost">
          <Link href={historyHref(tab, '')} scroll={false} prefetch={false}>返回最新</Link>
        </Button>}
        {(['previous', 'next'] as const).map(direction => {
          const cursor = data.pagination[tab][direction];
          const label = direction === 'previous' ? '上一页' : '下一页';
          return cursor ? <Button key={direction} size="sm" variant="outline" asChild>
            <Link href={historyHref(tab, cursor)} scroll={false} prefetch={false}>{label}</Link>
          </Button> : <Button key={direction} size="sm" variant="outline" disabled>{label}</Button>;
        })}
      </nav>
    </div>
      {tab === 'inbox' ? <ul className="divide-y">{data.inbox.length ? data.inbox.map(row =>
        <li key={row.id} className="py-3"><time className="text-xs text-muted-foreground" dateTime={row.createdAt}>{date(row.createdAt)}</time>
          <p className="mt-1 whitespace-pre-wrap break-words text-sm">{row.text}</p></li>) :
        <li className="py-3 text-sm text-muted-foreground">{cursors.inbox ? '此页已无收件箱消息。' : '收件箱暂无消息。'}</li>}</ul> :
        <ul className="divide-y">{data.activity.length ? data.activity.map(row =>
          <li key={row.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2.5 text-sm">
            <span className="font-medium">{row.label}</span><span>{kinds[row.kind]} · {statuses[row.status]}</span>
            <time className="ml-auto text-xs text-muted-foreground" dateTime={row.createdAt}>{date(row.createdAt)}</time>
          </li>) : <li className="py-3 text-sm text-muted-foreground">{cursors.activity ? '此页已无操作记录。' : '暂无连接操作记录。'}</li>}</ul>}
    </section>
  </div>;
}
