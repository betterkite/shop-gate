'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Bookmark, LayoutDashboard, LockKeyhole, Plus, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { BI_PANEL, BI_SELECT, BiNotice } from '@/components/bi/BiPrimitives';
import { AGENT_METRIC_LABELS } from '@/lib/bi/agent/browser';
import { decimalLabel } from '@/lib/bi/data-contracts';
import { directory, isPercentage, mutateBoard, openBoard } from '@/lib/workbench/boards/client';
import { boardsHref, dimensionNames, type Board, type BoardMutation, type Card } from '@/lib/workbench/boards/contracts';
import { BoardCardDetail } from './BoardCardDetail';

const message = (err: unknown) => err instanceof Error ? err.message : '操作失败，请重试。';
function Audience({ visibility }: { visibility: Board['visibility'] }) {
  const Icon = visibility === 'private' ? LockKeyhole : Users;
  return <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><Icon size={14} />
    {visibility === 'private' ? '仅自己可见' : '工作空间成员可见'}</span>;
}
function CreateBoard({ ws, created }: { ws: string; created: (id: string) => void }) {
  const [title, setTitle] = useState(''), [visibility, setVisibility] = useState<Board['visibility']>('private');
  const [id] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  return <details className="rounded-xl border border-border bg-card p-4">
    <summary className="cursor-pointer text-sm font-medium"><Plus className="mr-2 inline size-4 text-primary" />新建看板</summary>
    <form className="mt-4 flex flex-wrap items-end gap-3" onSubmit={async e => {
      e.preventDefault(); if (busy) return; setBusy(true); setError('');
      try { created((await mutateBoard(ws, { action: 'create', board: { id, title, visibility } })).board_id); }
      catch (err) { setError(message(err)); } finally { setBusy(false); }
    }}>
      <label className="grid grow gap-1 text-sm">看板名称<input required className={BI_SELECT} value={title}
        maxLength={100} onChange={e => setTitle(e.target.value)} placeholder="例如，门店经营周报" /></label>
      {!ws.startsWith('account:') && <label className="grid gap-1 text-sm">看板可见范围<select className={BI_SELECT}
        value={visibility} onChange={e => setVisibility(e.target.value === 'workspace' ? 'workspace' : 'private')}>
        <option value="private">仅自己可见</option><option value="workspace">工作空间成员可见</option></select></label>}
      <Button disabled={busy || !title.trim()}>{busy ? '正在创建…' : '创建'}</Button>
    </form>
    {visibility === 'workspace' && <p className="mt-3 text-xs text-muted-foreground">成员可见看板名称，各自保存的助手卡片仅本人可见。</p>}
    {error && <BiNotice error>{error}</BiNotice>}
  </details>;
}

export function BoardLibrary({ ws, boardId, cardId }: { ws: string; boardId?: string; cardId?: string }) {
  const router = useRouter();
  const [library, setLibrary] = useState<Awaited<ReturnType<typeof directory>>>();
  const [active, setActive] = useState<Awaited<ReturnType<typeof openBoard>>>();
  const [refresh, setRefresh] = useState(0), [filter, setFilter] = useState('');
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController(); setError('');
    Promise.all([directory(ws, controller.signal), boardId ? openBoard(ws, boardId, controller.signal) : undefined])
      .then(([list, detail]) => { if (!controller.signal.aborted) { setLibrary(list); setActive(detail); } })
      .catch(err => { if (!controller.signal.aborted) { setLibrary(undefined); setActive(undefined); setError(message(err)); } });
    return () => controller.abort();
  }, [ws, boardId, refresh]);
  async function change(command: BoardMutation) {
    if (busy) return;
    setBusy(true); setError('');
    try { await mutateBoard(ws, command); setRefresh(value => value + 1); }
    catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  const assistant = '/bi/assistant?' + new URLSearchParams({ workspace_id: ws });
  const boards = library?.boards.filter(b => b.title.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  return <section className="mx-auto w-full max-w-7xl space-y-6">
    {boardId && <Link href={boardsHref(ws)} className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-primary"><ArrowLeft size={16} />全部看板</Link>}
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div className="flex min-w-0 items-start gap-3">
        <span className="rounded-xl bg-primary/10 p-3 text-primary"><LayoutDashboard size={24} /></span>
        <div className="min-w-0"><h1 className="break-words text-2xl font-semibold tracking-tight">{active?.board.title ?? '经营看板'}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{active ? <Audience visibility={active.board.visibility} /> :
            '从经营助手保存分析结论，按看板归集和复核原始依据。'}</p></div>
      </div>
      <div className="flex flex-wrap items-center gap-2"><Button variant="ghost" asChild>
        <Link href={'/workbench?' + new URLSearchParams({ workspace_id: ws })}>{ws.startsWith('account:') ? '个人空间' : '共享空间'} · 切换空间</Link>
      </Button><Button variant="outline" asChild><Link href={assistant}>打开经营助手<ArrowRight /></Link></Button></div>
    </header>
    {error && <BiNotice error>{error} <button className="underline" onClick={() => setRefresh(n => n + 1)}>重新读取</button></BiNotice>}
    {!library && !error && <p role="status" className="text-sm text-muted-foreground">正在读取看板…</p>}
    {library && !boardId && <>
      {library.can_edit && <CreateBoard ws={ws} created={id => router.push(boardsHref(ws, id))} />}
      {library.boards.length > 0 && <label className="flex flex-wrap items-center gap-3 text-sm">查找看板
        <input className={BI_SELECT} placeholder="输入看板名称" type="search" value={filter} onChange={e => setFilter(e.target.value)} /></label>}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{boards?.map(b =>
        <Link key={b.id} href={boardsHref(ws, b.id)} className={BI_PANEL + ' group transition-colors hover:border-primary/60'}>
          <LayoutDashboard className="mb-5 size-5 text-primary" /><h2 className="mb-2 break-words text-lg font-semibold group-hover:text-primary">{b.title}</h2>
          <Audience visibility={b.visibility} />
        </Link>)}</div>
      {!boards?.length && <div className={BI_PANEL}><p>{filter ? '没有名称匹配的看板。' : '当前空间还没有可见的看板。'}</p>
        {library.can_edit && !filter && <p className="mt-2 text-sm text-muted-foreground">可先创建看板，也可以在经营助手的答案下选择“保存到看板”。</p>}</div>}
    </>}
    {library && active && <>
      {cardId ? <>
        <Link href={boardsHref(ws, active.board.id)} className="text-sm font-medium text-primary">返回卡片列表</Link>
        <BoardCardDetail ws={ws} boardId={active.board.id} cardId={cardId} />
      </> : <>
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <div><h2 className="font-semibold">我的分析卡片 <span className="ml-1 text-sm font-normal tabular-nums text-muted-foreground">{active.cards.length}</span></h2>
            <p className="mt-1 text-xs text-muted-foreground">助手卡片和依据明细仅保存者可见。</p></div>
          {library.can_edit && <details className="text-sm"><summary className="cursor-pointer text-primary">修改看板名称</summary>
            <form className="mt-2 flex gap-2" onSubmit={e => { e.preventDefault();
              void change({ action: 'rename', board_id: active.board.id, title: String(new FormData(e.currentTarget).get('title')).trim() }); }}>
              <input aria-label="看板名称" className={BI_SELECT} key={active.board.title} name="title" defaultValue={active.board.title} required maxLength={100} />
              <Button disabled={busy}>保存</Button></form></details>}
        </div>
        {!active.cards.length && <div className={BI_PANEL}><Bookmark className="mb-3 text-primary" /><h3 className="font-semibold">还没有保存的卡片</h3>
          <p className="my-3 text-sm text-muted-foreground">在经营助手中打开已完成的答案，将依据表保存到这张看板。</p>
          <Button variant="outline" asChild><Link href={assistant}>前往经营助手</Link></Button></div>}
        <div className="grid gap-4 lg:grid-cols-2">{active.cards.map((card, index) =>
          <CardTile key={card.id} ws={ws} boardId={active.board.id} card={card} busy={busy}
            prev={active.cards[index - 1]?.id} next={active.cards[index + 1]?.id} change={library.can_edit ? change : undefined} />)}</div>
      </>}
    </>}
  </section>;
}

function CardTile({ ws, boardId, card, prev, next, change, busy }: {
  ws: string; boardId: string; card: Card; prev?: string; next?: string; change?: (c: BoardMutation) => Promise<void>; busy: boolean;
}) {
  const metric = card.query.metrics[0], metrics = card.metadata.summary?.metrics;
  const hasMetric = metric && metrics && Object.hasOwn(metrics, metric);
  const ids = { board_id: boardId, card_id: card.id };
  return <article className={BI_PANEL + (card.width === 'full' ? ' lg:col-span-2' : '')}>
    <p className="text-xs font-medium text-primary">{dimensionNames[card.query.dimension]} · 数据版本 {card.dataset_version}</p>
    <Link href={boardsHref(ws, boardId, card.id)} className="mt-2 block break-words text-lg font-semibold hover:text-primary">{card.title}</Link>
    <p className="mt-1 text-xs text-muted-foreground">{card.metadata.range.start ?? '起始日期未记录'} 至 {card.metadata.range.end ?? '结束日期未记录'} · {card.total} 条原始记录</p>
    {hasMetric && <div className="mt-4 rounded-xl bg-muted/60 p-3"><p className="text-xs text-muted-foreground">查询范围合计 · {AGENT_METRIC_LABELS[metric]}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{decimalLabel(metrics[metric], isPercentage(metric))}</p></div>}
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3"><Link className="inline-flex items-center gap-1 text-sm font-medium text-primary"
      href={boardsHref(ws, boardId, card.id)}>查看完整卡片<ArrowRight size={14} /></Link>
      {change && <span className="flex gap-1">{(['up', 'down'] as const).map(direction => {
        const adjacent = direction === 'up' ? prev : next, Icon = direction === 'up' ? ArrowUp : ArrowDown;
        const label = direction === 'up' ? '上移' : '下移';
        return <Button key={direction} type="button" variant="ghost" size="icon" aria-label={label + card.title} title={label}
          disabled={busy || !adjacent} onClick={() => adjacent && void change({ action: 'move', ...ids, direction, adjacent_id: adjacent })}><Icon /></Button>;
      })}</span>}</div>
    {change && <details className="mt-2 border-t border-border pt-3 text-sm"><summary className="cursor-pointer text-muted-foreground">标题与布局</summary>
      <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); const fields = new FormData(e.currentTarget);
        void change({ action: 'style', ...ids, title: String(fields.get('title')), width: fields.get('width') === 'full' ? 'full' : 'half' }); }}>
        <label className="grid min-w-0 grow gap-1">标题<input className={BI_SELECT} name="title" maxLength={100} required key={card.title} defaultValue={card.title} /></label>
        <label className="grid gap-1">宽度<select className={BI_SELECT} name="width" defaultValue={card.width}><option value="half">半宽</option><option value="full">通栏</option></select></label>
        <Button disabled={busy}>保存</Button>
      </form></details>}
  </article>;
}
