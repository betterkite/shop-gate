'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { BookmarkPlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { BI_SELECT, BiNotice } from './BiPrimitives';
import { directory, mutateBoard } from '@/lib/workbench/boards/client';
import { boardsHref } from '@/lib/workbench/boards/contracts';

export function BiAssistantSaveCard({ workspaceId, datasetId, version, runId, evidenceIds, initialTitle }: {
  workspaceId: string; datasetId: string; version: number; runId: string; evidenceIds: string[]; initialTitle: string;
}) {
  const [open, setOpen] = useState(false);
  const [library, setLibrary] = useState<Awaited<ReturnType<typeof directory>>>();
  const [board, setBoard] = useState(''), [boardTitle, setBoardTitle] = useState('');
  const [result, setResult] = useState(evidenceIds[0]), [title, setTitle] = useState(initialTitle.slice(0, 100));
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [href, setHref] = useState('');
  const newId = useRef('');
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setError(''); setLibrary(undefined);
    directory(workspaceId, controller.signal).then(data => {
      if (!controller.signal.aborted) { setLibrary(data); setBoard(data.boards[0]?.id ?? ''); }
    }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [open, workspaceId]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !library?.can_edit) return;
    setBusy(true); setError('');
    try {
      newId.current ||= crypto.randomUUID();
      const target = board || newId.current;
      const saved = await mutateBoard(workspaceId, { action: 'save', board_id: target, run_id: runId,
        result_id: result, dataset_id: datasetId, dataset_version: version, title,
        ...(!board && { new_board: { id: target, title: boardTitle, visibility: 'private' } }) });
      setHref(boardsHref(workspaceId, saved.board_id, saved.card_id)); setOpen(false);
      newId.current = '';
    } catch (err) { setError(err instanceof Error ? err.message : '卡片保存失败。'); }
    finally { setBusy(false); }
  }
  return <div className="flex flex-wrap items-center gap-3">
    <Sheet open={open} onOpenChange={value => { if (!busy) setOpen(value); }}>
      <SheetTrigger asChild><Button size="sm" variant="outline"><BookmarkPlus />保存到看板</Button></SheetTrigger>
      <SheetContent className="w-full overflow-y-auto p-6 sm:max-w-md">
        <SheetHeader><SheetTitle>保存答案与依据</SheetTitle><SheetDescription>
          保存数据版本 {version} 的完整依据表。卡片和原对话仅自己可见。
        </SheetDescription></SheetHeader>
        {error && <div className="mt-4"><BiNotice error>{error}</BiNotice></div>}
        {!library && !error && <p role="status" className="mt-5 text-sm">正在读取看板…</p>}
        {library && !library.can_edit && <p className="mt-5 text-sm">当前工作空间仅允许查看看板。</p>}
        {library?.can_edit && <form className="mt-6 grid gap-5" onSubmit={save}>
          {evidenceIds.length > 1 && <label className="grid gap-2 text-sm">依据表
            <select className={BI_SELECT} value={result} onChange={e => setResult(e.target.value)}>
              {evidenceIds.map((id, i) => <option value={id} key={id}>依据 {i + 1}</option>)}
            </select></label>}
          <label className="grid gap-2 text-sm">卡片标题<input required className={BI_SELECT} maxLength={100}
            value={title} onChange={e => setTitle(e.target.value)} /></label>
          <label className="grid gap-2 text-sm">目标看板<select className={BI_SELECT} value={board} onChange={e => setBoard(e.target.value)}>
            {library.boards.map(b => <option value={b.id} key={b.id}>{b.title} · {b.visibility === 'private' ? '仅自己' : '工作空间'}</option>)}
            <option value="">新建私有看板</option></select></label>
          {!board && <label className="grid gap-2 text-sm">新看板名称<input required value={boardTitle} maxLength={100}
            className={BI_SELECT} onChange={e => setBoardTitle(e.target.value)} placeholder="例如，周度经营复盘" /></label>}
          <Button disabled={busy || !title.trim() || (!board && !boardTitle.trim())}>{busy ? '正在保存…' : '保存卡片'}</Button>
        </form>}
      </SheetContent>
    </Sheet>
    {href && <Link href={href} className="text-sm font-medium text-primary underline">查看已保存的卡片</Link>}
  </div>;
}
