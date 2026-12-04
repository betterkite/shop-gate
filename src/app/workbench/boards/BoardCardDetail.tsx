'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Download, ExternalLink, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { BiEvidenceScope, BiEvidenceTable } from '@/components/bi/BiAssistantEvidence';
import { BI_PANEL, BI_SELECT, BiNotice, BiPagination } from '@/components/bi/BiPrimitives';
import { BiAnswerMarkdown } from '@/components/bi/BiAnswerMarkdown';
import { exportCard, openCard } from '@/lib/workbench/boards/client';
import { dimensionNames, evidenceHref, type CardDetail } from '@/lib/workbench/boards/contracts';
import type { LedgerRow } from '@/lib/bi/overview-contracts';

export function BoardCardDetail({ ws, boardId, cardId }: { ws: string; boardId: string; cardId: string }) {
  const [typed, setTyped] = useState(''), [search, setSearch] = useState(''), [page, setPage] = useState(1);
  const [loaded, setLoaded] = useState<{ detail: CardDetail; search: string }>();
  const [picked, setPicked] = useState<LedgerRow[]>([]);
  const [error, setError] = useState(''), [actionError, setActionError] = useState(''), [refresh, setRefresh] = useState(0);
  const [exporting, setExporting] = useState(false);
  const download = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController(); setLoaded(undefined); setError(''); setActionError('');
    openCard(ws, boardId, cardId, page, search, controller.signal)
      .then(detail => { if (!controller.signal.aborted) setLoaded({ detail, search }); })
      .catch(err => { if (!controller.signal.aborted) { setPicked([]); setError(err.message); } });
    return () => { controller.abort(); download.current?.abort(); };
  }, [ws, boardId, cardId, page, search, refresh]);
  const detail = loaded?.search === search && loaded.detail.page === page ? loaded.detail : undefined;
  if (error) return <BiNotice error>{error} <button className="underline" onClick={() => setRefresh(n => n + 1)}>重新读取</button></BiNotice>;
  if (!detail) return <p role="status" className="text-sm text-muted-foreground">正在读取原始答案与依据…</p>;
  const { card } = detail;
  const data = { evidence_id: card.result_id, metadata: card.metadata, query: card.query, rows: detail.rows,
    total: detail.total, page, page_size: 20 as const };
  async function saveFile(value: CardDetail) {
    download.current?.abort();
    const controller = new AbortController(); download.current = controller; setExporting(true); setActionError('');
    try {
      const blob = await exportCard(value, search, controller.signal);
      const url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = value.card.title.replace(/[\\/:*?"<>|]/g, '_') + '-v' + value.card.dataset_version + '.csv';
      a.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) { if (!controller.signal.aborted) setActionError(err instanceof Error ? err.message : '导出失败。'); }
    finally { if (download.current === controller) setExporting(false); }
  }
  function toggle(position: number) {
    const row = data.rows[(position - 1) % 20];
    if (!row) return;
    setActionError('');
    if (picked.some(item => item.key === row.key)) setPicked(picked.filter(item => item.key !== row.key));
    else if (picked.length < 2) setPicked([...picked, row]);
    else setActionError('已选两行。请先取消其中一行，再选择其他记录。');
  }
  return <article className="space-y-5">
    <section className={BI_PANEL}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><p className="text-xs font-medium text-primary">{dimensionNames[card.query.dimension]} · 私有分析卡片</p>
          <h2 className="mt-2 break-words text-xl font-semibold">{card.title}</h2></div>
        <Button variant="outline" size="sm" asChild><Link href={evidenceHref(detail)}>打开原始依据<ExternalLink /></Link></Button>
      </div>
      <div className="my-4 rounded-xl border-l-2 border-primary bg-primary/5 p-4"><p className="text-xs font-medium text-muted-foreground">原始问题</p>
        <p className="mt-1 whitespace-pre-wrap break-words text-sm">{detail.instruction}</p></div>
      <BiAnswerMarkdown text={detail.answer.text} />
      <details className="mt-4 border-t border-border pt-3 text-sm"><summary className="cursor-pointer">查询范围与来源</summary>
        <BiEvidenceScope data={data} />
        <dl className="mt-3 grid gap-1 break-all text-xs text-muted-foreground">
          <div><dt className="inline">数据集 · </dt><dd className="inline">{card.dataset_id}</dd></div>
          <div><dt className="inline">分析执行 · </dt><dd className="inline">{card.run_id}</dd></div>
          <div><dt className="inline">依据表 · </dt><dd className="inline">{card.result_id}</dd></div>
        </dl>
      </details>
    </section>
    <section className={BI_PANEL}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h3 className="text-lg font-semibold">依据明细</h3>
          <p className="mt-1 text-xs text-muted-foreground">数据版本 {card.dataset_version} · 共 {card.total} 条原始记录。可跨页选两行对比。</p></div>
        <Button variant="outline" disabled={exporting} onClick={() => void saveFile(detail)}><Download />{exporting ? '正在导出…' : '导出当前结果 CSV'}</Button>
      </div>
      <form className="my-4 flex flex-wrap items-end gap-2" onSubmit={e => {
        e.preventDefault(); setPage(1); setSearch(typed.trim()); setPicked([]); setActionError('');
      }}>
        <label className="grid gap-1 text-sm">筛选记录<input type="search" className={BI_SELECT} maxLength={150}
          placeholder="对象名称、编号或日期" value={typed} onChange={e => setTyped(e.target.value)} /></label>
        <Button variant="secondary"><Search />筛选</Button>
        {search && <Button type="button" variant="ghost" onClick={() => { setSearch(''); setTyped(''); setPage(1); setPicked([]); }}>清除筛选</Button>}
      </form>
      {search && <p className="text-sm text-muted-foreground">“{search}” 匹配 {detail.total} 行</p>}
      {actionError && <BiNotice error>{actionError}</BiNotice>}
      {picked.length > 0 && <section aria-label="所选记录对比" className="my-4 rounded-xl border border-primary/25 bg-primary/5 p-3">
        <div className="flex flex-wrap items-center justify-between"><h4 className="font-medium">记录对比 · 已选 {picked.length} / 2 行</h4>
          <Button size="sm" variant="ghost" onClick={() => { setPicked([]); setActionError(''); }}>清空对比</Button></div>
        <BiEvidenceTable data={{ ...data, page: 1, total: picked.length, rows: picked }} />
      </section>}
      <BiEvidenceTable data={data} compare onToggle={toggle} selected={detail.rows.flatMap((r, i) =>
        picked.some(p => p.key === r.key) ? [(page - 1) * 20 + i + 1] : [])} />
      <BiPagination label="依据明细分页" total={detail.total} page={page} change={setPage} />
    </section>
  </article>;
}
